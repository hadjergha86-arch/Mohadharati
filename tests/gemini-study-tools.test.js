'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
    GeminiStudyError,
    summarizeLectureTranscript,
    generateLectureQuiz,
    buildSummaryPrompt,
    buildQuizPrompt,
    parseQuizQuestions,
    extractCandidateText
} = require('../gemini-study-tools');

test('buildSummaryPrompt يتضمن السياق والنص المفرغ دون بيانات صوتية', () => {
    const prompt = buildSummaryPrompt({
        transcript: 'تتناول المحاضرة مبادئ البنيوية في اللسانيات.',
        lectureName: 'مدخل إلى البنيوية',
        subjectName: 'اللسانيات العامة'
    });

    assert.match(prompt, /اللسانيات العامة/);
    assert.match(prompt, /مدخل إلى البنيوية/);
    assert.match(prompt, /تتناول المحاضرة مبادئ البنيوية/);
    assert.match(prompt, /عناوين/);
});

test('summarizeLectureTranscript يرسل النص فقط عبر x-goog-api-key ويعيد الملخص', async () => {
    let capturedUrl = '';
    let capturedOptions = null;

    const fakeFetch = async (url, options) => {
        capturedUrl = url;
        capturedOptions = options;
        return {
            ok: true,
            status: 200,
            headers: new Headers(),
            text: async () => JSON.stringify({
                candidates: [
                    {
                        content: {
                            parts: [
                                { text: '## الفكرة العامة\nتلخص المحاضرة أسس المنهج البنيوي.\n' },
                                { text: '## المفاهيم الأساسية\n- البنية والنسق.' }
                            ]
                        }
                    }
                ]
            })
        };
    };

    const result = await summarizeLectureTranscript({
        transcript: 'نص المحاضرة المفرغ الكامل.',
        lectureName: 'المحاضرة الأولى',
        subjectName: 'مناهج البحث',
        apiKey: 'fake-gemini-key',
        model: 'gemini-2.5-flash',
        fetchImpl: fakeFetch
    });

    assert.ok(!capturedUrl.includes('fake-gemini-key'));
    assert.equal(capturedOptions.method, 'POST');
    assert.equal(capturedOptions.headers['x-goog-api-key'], 'fake-gemini-key');

    const body = JSON.parse(capturedOptions.body);
    assert.equal(body.contents.length, 1);
    assert.equal(body.contents[0].parts.length, 1);
    assert.match(body.contents[0].parts[0].text, /نص المحاضرة المفرغ الكامل/);

    assert.match(result.summary, /## الفكرة العامة/);
    assert.match(result.summary, /## المفاهيم الأساسية/);
    assert.equal(result.model, 'gemini-2.5-flash');
    assert.equal(result.characters, result.summary.length);
});

test('غياب مفتاح Gemini يعطي خطأ تهيئة 500', async () => {
    const previousKey = process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_API_KEY;

    try {
        await assert.rejects(
            () => summarizeLectureTranscript({ transcript: 'نص تجريبي', apiKey: '' }),
            error => error instanceof GeminiStudyError && error.statusCode === 500 && error.code === 'GEMINI_CONFIG_MISSING'
        );
    } finally {
        if (previousKey !== undefined) {
            process.env.GEMINI_API_KEY = previousKey;
        }
    }
});

test('النص المفرغ الفارغ يعطي خطأ 400 دون استدعاء Gemini', async () => {
    let called = false;

    await assert.rejects(
        () => summarizeLectureTranscript({
            transcript: '   ',
            apiKey: 'fake-key',
            fetchImpl: async () => {
                called = true;
                throw new Error('should not be called');
            }
        }),
        error => error instanceof GeminiStudyError && error.statusCode === 400 && error.code === 'EMPTY_TRANSCRIPT'
    );

    assert.equal(called, false);
});

test('استجابة 429 من Gemini تُرجع خطأ 429 مع retryAfter', async () => {
    await assert.rejects(
        () => summarizeLectureTranscript({
            transcript: 'نص صالح للتلخيص',
            apiKey: 'fake-key',
            fetchImpl: async () => ({
                ok: false,
                status: 429,
                headers: new Headers({ 'retry-after': '12' }),
                text: async () => JSON.stringify({ error: { message: 'Quota exceeded' } })
            })
        }),
        error => error instanceof GeminiStudyError && error.statusCode === 429 && error.retryAfter === 12
    );
});

test('استجابة 403 من Gemini تُرجع خطأ 502 GEMINI_AUTH_ERROR', async () => {
    await assert.rejects(
        () => summarizeLectureTranscript({
            transcript: 'نص صالح للتلخيص',
            apiKey: 'invalid-key',
            fetchImpl: async () => ({
                ok: false,
                status: 403,
                headers: new Headers(),
                text: async () => '{}'
            })
        }),
        error => error instanceof GeminiStudyError && error.statusCode === 502 && error.code === 'GEMINI_AUTH_ERROR'
    );
});

test('انتهاء المهلة يعطي خطأ 504 GEMINI_TIMEOUT', async () => {
    await assert.rejects(
        () => summarizeLectureTranscript({
            transcript: 'نص صالح للتلخيص',
            apiKey: 'fake-key',
            fetchImpl: async () => {
                const err = new Error('aborted');
                err.name = 'AbortError';
                throw err;
            }
        }),
        error => error instanceof GeminiStudyError && error.statusCode === 504 && error.code === 'GEMINI_TIMEOUT'
    );
});

test('الاستجابة الفارغة من Gemini تُرجع خطأ 502 GEMINI_EMPTY_RESPONSE', async () => {
    await assert.rejects(
        () => summarizeLectureTranscript({
            transcript: 'نص صالح للتلخيص',
            apiKey: 'fake-key',
            fetchImpl: async () => ({
                ok: true,
                status: 200,
                headers: new Headers(),
                text: async () => JSON.stringify({ candidates: [] })
            })
        }),
        error => error instanceof GeminiStudyError && error.statusCode === 502 && error.code === 'GEMINI_EMPTY_RESPONSE'
    );

    assert.equal(extractCandidateText({ candidates: [] }), '');
});

test('buildQuizPrompt يضمّن الأسئلة السابقة لتجنب التكرار ومعرّف التنويع', () => {
    const prompt = buildQuizPrompt({
        transcript: 'تشرح المحاضرة مكونات الجملة الاسمية في اللغة العربية.',
        lectureName: 'الجملة الاسمية',
        subjectName: 'النحو العربي',
        questionCount: 5,
        previousQuestions: ['ما هو المبتدأ؟', 'ما علامة رفع الخبر؟'],
        variationSeed: 'seed-123'
    });

    assert.match(prompt, /النحو العربي/);
    assert.match(prompt, /الجملة الاسمية/);
    assert.match(prompt, /ما هو المبتدأ؟/);
    assert.match(prompt, /seed-123/);
});

test('parseQuizQuestions يقبل JSON مغلف بـ markdown ويفلتر الأسئلة غير الصالحة', () => {
    const raw = '```json\n' + JSON.stringify({
        questions: [
            {
                q: 'سؤال صحيح؟',
                options: ['أ', 'ب', 'ج', 'د'],
                answer: 2,
                explanation: 'لأن الخيار ج هو الصحيح.'
            },
            {
                q: 'سؤال فهرسه خاطئ',
                options: ['أ', 'ب'],
                answer: 9,
                explanation: 'غير صالح'
            }
        ]
    }) + '\n```';

    const parsed = parseQuizQuestions(raw);
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].q, 'سؤال صحيح؟');
    assert.equal(parsed[0].answer, 2);
    assert.equal(parsed[0].explanation, 'لأن الخيار ج هو الصحيح.');
});

test('generateLectureQuiz يرسل النص فقط بصيغة JSON ويعيد أسئلة منظمة', async () => {
    let capturedBody = null;

    const result = await generateLectureQuiz({
        transcript: 'نص المحاضرة المفرغ حول الصوتيات.',
        lectureName: 'علم الأصوات',
        subjectName: 'اللسانيات',
        questionCount: 4,
        previousQuestions: ['سؤال سابق 1'],
        variationSeed: 'v-1',
        apiKey: 'fake-key',
        model: 'gemini-3.5-flash',
        fetchImpl: async (url, options) => {
            capturedBody = JSON.parse(options.body);
            return {
                ok: true,
                status: 200,
                headers: new Headers(),
                text: async () => JSON.stringify({
                    candidates: [{
                        content: {
                            parts: [{
                                text: JSON.stringify({
                                    questions: [
                                        {
                                            q: 'ما موضوع المحاضرة؟',
                                            options: ['الصوتيات', 'الكيمياء', 'الفيزياء', 'الفلك'],
                                            answer: 0,
                                            explanation: 'ورد في النص أن المحاضرة حول الصوتيات.'
                                        },
                                        {
                                            q: 'أي مجال تنتمي إليه المحاضرة؟',
                                            options: ['الرياضيات', 'اللسانيات', 'الطب', 'الهندسة'],
                                            answer: 1,
                                            explanation: 'تنتمي إلى مقياس اللسانيات.'
                                        }
                                    ]
                                })
                            }]
                        }
                    }]
                })
            };
        }
    });

    assert.equal(capturedBody.generationConfig.responseMimeType, 'application/json');
    assert.equal(result.totalQuestions, 2);
    assert.equal(result.questions[0].answer, 0);
    assert.equal(result.model, 'gemini-3.5-flash');
});
