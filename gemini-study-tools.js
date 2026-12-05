'use strict';

const DEFAULT_GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
const DEFAULT_GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash';
const DEFAULT_REQUEST_TIMEOUT_MS = 120 * 1000;
const MAX_TRANSCRIPT_CHARS = 400000;
const DEFAULT_QUIZ_QUESTION_COUNT = 5;

class GeminiStudyError extends Error {
    constructor(message, options = {}) {
        super(message);
        this.name = 'GeminiStudyError';
        this.statusCode = Number(options.statusCode) || 500;
        this.code = options.code || 'GEMINI_ERROR';
        if (options.retryAfter) {
            this.retryAfter = options.retryAfter;
        }
        if (options.cause) {
            this.cause = options.cause;
        }
    }
}

function formatLectureContext({ lectureName, subjectName }) {
    const contextLines = [];

    if (subjectName && String(subjectName).trim()) {
        contextLines.push(`المقياس: ${String(subjectName).trim()}`);
    }
    if (lectureName && String(lectureName).trim()) {
        contextLines.push(`عنوان المحاضرة: ${String(lectureName).trim()}`);
    }

    return contextLines.length > 0 ? `${contextLines.join('\n')}\n\n` : '';
}

function buildSummaryPrompt({ transcript, lectureName, subjectName }) {
    const header = formatLectureContext({ lectureName, subjectName });

    return [
        'أنت مساعد أكاديمي متخصص في تلخيص المحاضرات الجامعية باللغة العربية الفصحى الواضحة.',
        'لخّص نص المحاضرة التالي تلخيصاً علمياً منظماً ودقيقاً اعتماداً على النص المرفق فقط دون إضافة معلومات من خارج النص.',
        '',
        'متطلبات التنسيق والمحتوى:',
        '1. ابدأ بفقرة تمهيدية موجزة توضح الفكرة العامة للمحاضرة.',
        '2. قسّم الملخص إلى عناوين واضحة ومباشرة (باستخدام ## للعنوان الرئيسي و### للعناوين الفرعية).',
        '3. حافظ على الأفكار الأساسية، المفاهيم، والمصطلحات والتعريفات المهمة كما وردت في المحاضرة.',
        '4. اكتب فقرات مترابطة وواضحة، واستخدم النقاط (- ) عند تعداد العناصر أو الخصائص أو الخطوات.',
        '5. اختم بخلاصة مركزة لأهم النقاط التي ينبغي للطالب تذكرها.',
        '',
        `${header}النص المفرغ للمحاضرة:`,
        transcript
    ].join('\n');
}

function buildQuizPrompt({
    transcript,
    lectureName,
    subjectName,
    questionCount = DEFAULT_QUIZ_QUESTION_COUNT,
    previousQuestions = [],
    variationSeed = ''
}) {
    const header = formatLectureContext({ lectureName, subjectName });
    const count = Math.min(Math.max(Number(questionCount) || DEFAULT_QUIZ_QUESTION_COUNT, 3), 10);
    const recentList = Array.isArray(previousQuestions)
        ? previousQuestions
            .map(item => String(item || '').trim())
            .filter(Boolean)
            .slice(0, 15)
        : [];

    const avoidanceBlock = recentList.length > 0
        ? [
            '',
            'أسئلة سابقة يجب تجنّب تكرارها أو إعادة صياغتها، واختر زوايا ومفاهيم وتفاصيل أخرى من النص:',
            ...recentList.map((q, idx) => `${idx + 1}. ${q}`)
        ].join('\n')
        : '';

    const seedLine = variationSeed ? `\nمعرّف التنويع لهذه المحاولة: ${String(variationSeed)}` : '';

    return [
        'أنت أستاذ جامعي متخصص في إعداد الامتحانات التفاعلية الدقيقة باللغة العربية الفصحى.',
        `أنشئ امتحاناً من ${count} أسئلة اختيار من متعدد اعتماداً حصرياً على النص المفرغ للمحاضرة التالية، دون أي معلومات من خارج النص.`,
        '',
        'شروط الجودة:',
        '1. لكل سؤال 4 خيارات متقاربة ومعقولة، وإجابة واحدة صحيحة فقط.',
        '2. ركّز على الفهم، المفاهيم، التعريفات، الفروق، والتطبيقات الواردة في المحاضرة.',
        '3. أضف تفسيراً علمياً واضحاً وموجزاً (explanation) لكل سؤال يوضح سبب صحة الإجابة اعتماداً على النص.',
        '4. نوّع مواضع الأسئلة في النص واجعلها مختلفة عن أي أسئلة سابقة.',
        '5. أرجع النتيجة بصيغة JSON صالحة فقط بالبنية التالية دون أي نص إضافي:',
        '{"questions":[{"q":"نص السؤال","options":["خيار 1","خيار 2","خيار 3","خيار 4"],"answer":0,"explanation":"تفسير الإجابة"}]}',
        'حيث answer هو رقم فهرس الإجابة الصحيحة من 0 إلى 3.',
        seedLine,
        avoidanceBlock,
        '',
        `${header}النص المفرغ للمحاضرة:`,
        transcript
    ].join('\n');
}

function extractCandidateText(payload) {
    const candidates = payload && Array.isArray(payload.candidates) ? payload.candidates : [];
    for (const candidate of candidates) {
        const parts = candidate && candidate.content && Array.isArray(candidate.content.parts)
            ? candidate.content.parts
            : [];
        const text = parts
            .map(part => (part && typeof part.text === 'string' ? part.text : ''))
            .join('')
            .trim();
        if (text) {
            return text;
        }
    }
    return '';
}

function parseRetryAfter(headers) {
    if (!headers || typeof headers.get !== 'function') {
        return null;
    }
    const raw = headers.get('retry-after');
    if (!raw) {
        return null;
    }
    const seconds = Number(raw);
    return Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds) : null;
}

function parseQuizQuestions(rawText) {
    const cleaned = String(rawText || '')
        .trim()
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```$/i, '')
        .trim();

    let parsed;
    try {
        parsed = JSON.parse(cleaned);
    } catch (error) {
        throw new GeminiStudyError('تعذر قراءة صيغة أسئلة الامتحان من خدمة الذكاء الاصطناعي.', {
            statusCode: 502,
            code: 'GEMINI_INVALID_QUIZ_JSON',
            cause: error
        });
    }

    const list = Array.isArray(parsed)
        ? parsed
        : (parsed && Array.isArray(parsed.questions) ? parsed.questions : null);

    if (!list || list.length === 0) {
        throw new GeminiStudyError('لم تُرجع خدمة الذكاء الاصطناعي أسئلة صالحة للامتحان.', {
            statusCode: 502,
            code: 'GEMINI_INVALID_QUIZ'
        });
    }

    const normalized = [];
    for (const item of list) {
        if (!item || typeof item !== 'object') {
            continue;
        }
        const q = typeof item.q === 'string' ? item.q.trim() : '';
        const options = Array.isArray(item.options)
            ? item.options.map(opt => String(opt == null ? '' : opt).trim()).filter(Boolean)
            : [];
        const answer = Number.isInteger(item.answer)
            ? item.answer
            : Number.parseInt(item.answer, 10);
        const explanation = typeof item.explanation === 'string' && item.explanation.trim()
            ? item.explanation.trim()
            : 'تستند هذه الإجابة إلى ما ورد في النص المفرغ للمحاضرة.';

        if (!q || options.length < 2 || !Number.isInteger(answer) || answer < 0 || answer >= options.length) {
            continue;
        }

        normalized.push({ q, options, answer, explanation });
    }

    if (normalized.length === 0) {
        throw new GeminiStudyError('لم تحتوي استجابة الذكاء الاصطناعي على أسئلة مكتملة وصالحة.', {
            statusCode: 502,
            code: 'GEMINI_INVALID_QUIZ'
        });
    }

    return normalized;
}

async function callGeminiGenerateContent({
    prompt,
    generationConfig,
    apiKey,
    model,
    apiBaseUrl,
    timeoutMs,
    fetchImpl,
    actionLabel = 'المعالجة'
}) {
    const resolvedKey = String(apiKey || process.env.GEMINI_API_KEY || '').trim();
    if (!resolvedKey) {
        throw new GeminiStudyError(`خدمة ${actionLabel} غير مهيأة على الخادم (مفتاح Gemini مفقود).`, {
            statusCode: 500,
            code: 'GEMINI_CONFIG_MISSING'
        });
    }

    const resolvedModel = String(model || DEFAULT_GEMINI_MODEL).trim();
    const baseUrl = String(apiBaseUrl || DEFAULT_GEMINI_BASE_URL).replace(/\/+$/, '');
    const endpoint = `${baseUrl}/models/${encodeURIComponent(resolvedModel)}:generateContent`;
    const resolverFetch = fetchImpl || globalThis.fetch;

    if (typeof resolverFetch !== 'function') {
        throw new GeminiStudyError(`تعذر تهيئة عميل الشبكة لخدمة ${actionLabel}.`, {
            statusCode: 500,
            code: 'FETCH_UNAVAILABLE'
        });
    }

    const timeout = Number(timeoutMs) || DEFAULT_REQUEST_TIMEOUT_MS;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);

    const requestBody = {
        contents: [
            {
                role: 'user',
                parts: [{ text: prompt }]
            }
        ],
        generationConfig: generationConfig || { temperature: 0.3 }
    };

    let response;
    try {
        response = await resolverFetch(endpoint, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'x-goog-api-key': resolvedKey
            },
            body: JSON.stringify(requestBody),
            signal: controller.signal
        });
    } catch (error) {
        if (error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
            throw new GeminiStudyError(`انتهت مهلة الاتصال بخدمة ${actionLabel}. يرجى المحاولة مرة أخرى.`, {
                statusCode: 504,
                code: 'GEMINI_TIMEOUT',
                cause: error
            });
        }

        throw new GeminiStudyError(`تعذر الاتصال بخدمة ${actionLabel} حالياً.`, {
            statusCode: 502,
            code: 'GEMINI_NETWORK',
            cause: error
        });
    } finally {
        clearTimeout(timer);
    }

    let payload = null;
    try {
        const rawText = await response.text();
        payload = rawText ? JSON.parse(rawText) : null;
    } catch (parseError) {
        payload = null;
    }

    if (!response.ok) {
        const retryAfter = parseRetryAfter(response.headers);
        const providerError = payload && payload.error ? payload.error : null;
        const providerMessage = providerError && typeof providerError.message === 'string'
            ? providerError.message.trim()
            : '';

        console.error('Gemini generateContent error:', {
            status: response.status,
            model: resolvedModel,
            providerStatus: providerError && providerError.status ? providerError.status : undefined,
            providerMessage: providerMessage || undefined
        });

        if (response.status === 429) {
            throw new GeminiStudyError(`خدمة ${actionLabel} مشغولة حالياً (تجاوز حد الطلبات). انتظر قليلاً ثم أعد المحاولة.`, {
                statusCode: 429,
                code: 'GEMINI_RATE_LIMIT',
                retryAfter
            });
        }

        if (response.status === 401 || response.status === 403) {
            throw new GeminiStudyError(`تعذر التحقق من صلاحية مفتاح خدمة ${actionLabel} على الخادم.`, {
                statusCode: 502,
                code: 'GEMINI_AUTH_ERROR'
            });
        }

        throw new GeminiStudyError(`تعذر إتمام ${actionLabel} من خدمة الذكاء الاصطناعي حالياً.`, {
            statusCode: 502,
            code: 'GEMINI_HTTP_ERROR'
        });
    }

    const text = extractCandidateText(payload);
    if (!text) {
        throw new GeminiStudyError(`لم ترجع خدمة ${actionLabel} نصاً صالحاً. يرجى إعادة المحاولة.`, {
            statusCode: 502,
            code: 'GEMINI_EMPTY_RESPONSE'
        });
    }

    return { text, model: resolvedModel };
}

function validateTranscript(rawTranscript, emptyMessage) {
    const trimmed = typeof rawTranscript === 'string' ? rawTranscript.trim() : '';
    if (!trimmed) {
        throw new GeminiStudyError(emptyMessage, {
            statusCode: 400,
            code: 'EMPTY_TRANSCRIPT'
        });
    }
    return trimmed.length > MAX_TRANSCRIPT_CHARS
        ? trimmed.slice(0, MAX_TRANSCRIPT_CHARS)
        : trimmed;
}

async function summarizeLectureTranscript(options = {}) {
    const transcript = validateTranscript(
        options.transcript,
        'لا يوجد نص مفرغ لهذه المحاضرة لتلخيصه.'
    );

    const { text, model } = await callGeminiGenerateContent({
        prompt: buildSummaryPrompt({
            transcript,
            lectureName: options.lectureName,
            subjectName: options.subjectName
        }),
        generationConfig: { temperature: 0.3 },
        apiKey: options.apiKey,
        model: options.model,
        apiBaseUrl: options.apiBaseUrl,
        timeoutMs: options.timeoutMs,
        fetchImpl: options.fetchImpl,
        actionLabel: 'التلخيص'
    });

    return {
        summary: text,
        model,
        characters: text.length
    };
}

async function generateLectureQuiz(options = {}) {
    const transcript = validateTranscript(
        options.transcript,
        'لا يوجد نص مفرغ لهذه المحاضرة لإنشاء امتحان منها.'
    );

    const { text, model } = await callGeminiGenerateContent({
        prompt: buildQuizPrompt({
            transcript,
            lectureName: options.lectureName,
            subjectName: options.subjectName,
            questionCount: options.questionCount,
            previousQuestions: options.previousQuestions,
            variationSeed: options.variationSeed
        }),
        generationConfig: {
            temperature: 0.7,
            responseMimeType: 'application/json'
        },
        apiKey: options.apiKey,
        model: options.model,
        apiBaseUrl: options.apiBaseUrl,
        timeoutMs: options.timeoutMs,
        fetchImpl: options.fetchImpl,
        actionLabel: 'إنشاء الامتحان'
    });

    const questions = parseQuizQuestions(text);

    return {
        questions,
        totalQuestions: questions.length,
        model
    };
}

module.exports = {
    GeminiStudyError,
    summarizeLectureTranscript,
    generateLectureQuiz,
    buildSummaryPrompt,
    buildQuizPrompt,
    parseQuizQuestions,
    extractCandidateText
};
