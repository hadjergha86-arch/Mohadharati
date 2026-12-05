'use strict';

const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const DEFAULT_COHERE_URL = 'https://api.cohere.com/v2/audio/transcriptions';
const DEFAULT_COHERE_MODEL = 'cohere-transcribe-arabic-07-2026';

const DEFAULT_MAX_CHUNK_BYTES = 20 * 1024 * 1024;
const COHERE_HARD_MAX_BYTES = 25 * 1024 * 1024;

// Legacy: يبقى لدالة buildChunkPlan والاختبارات القديمة فقط، ولا يُستخدم في مسار الإنتاج.
const DEFAULT_CHUNK_SECONDS = 900;
const DEFAULT_OVERLAP_SECONDS = 3;
const DEFAULT_BITRATE_KBPS = 96;

// تقسيم الإنتاج الجديد: الحجم الفعلي أولاً، والمدة قيد أمان إضافي.
const DEFAULT_MAX_CHUNK_SECONDS = 25 * 60;
const DEFAULT_CHUNK_SIZE_UTILIZATION = 0.95;
const CHUNK_RESPLIT_SAFETY = 0.95;
const MIN_CHUNK_SECONDS = 1;

const DEFAULT_MAX_REQUESTS_PER_MINUTE = 5;
const DEFAULT_RATE_LIMIT_WINDOW_MS = 60 * 1000;

const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_RETRY_BASE_DELAY_MS = 2000;
const DEFAULT_REQUEST_TIMEOUT_MS = 180 * 1000;
const DEFAULT_NORMALIZE_TIMEOUT_MS = 30 * 60 * 1000;
const DEFAULT_FFMPEG_TIMEOUT_MS = 5 * 60 * 1000;

const MIN_OVERLAP_WORDS = 3;
const MAX_OVERLAP_WORDS = 40;
const TEMP_PREFIX = 'mohadarati-transcribe-';

class TranscriptionError extends Error {
    constructor(message, options = {}) {
        super(message);
        this.name = 'TranscriptionError';
        this.statusCode = Number(options.statusCode) || 500;
        this.code = options.code || 'TRANSCRIPTION_ERROR';
        this.chunkIndex = options.chunkIndex || null;
        this.retryAfter = options.retryAfter || null;
        if (options.cause) {
            this.cause = options.cause;
        }
    }
}

function defaultSleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function resolveFfmpegPath(explicitPath) {
    if (explicitPath) {
        return explicitPath;
    }

    if (process.env.FFMPEG_PATH) {
        return process.env.FFMPEG_PATH;
    }

    try {
        const ffmpegStatic = require('ffmpeg-static');
        if (typeof ffmpegStatic === 'string' && ffmpegStatic) {
            return ffmpegStatic;
        }
    } catch (error) {
        // سيُستخدم الأمر النظامي كبديل عند عدم توفر الحزمة.
    }

    return 'ffmpeg';
}

function resolveFfprobePath(explicitPath) {
    if (explicitPath) {
        return explicitPath;
    }

    if (process.env.FFPROBE_PATH) {
        return process.env.FFPROBE_PATH;
    }

    try {
        const ffprobeStatic = require('ffprobe-static');
        if (typeof ffprobeStatic === 'string' && ffprobeStatic) {
            return ffprobeStatic;
        }
        if (ffprobeStatic && typeof ffprobeStatic.path === 'string' && ffprobeStatic.path) {
            return ffprobeStatic.path;
        }
    } catch (error) {
        // سيُستخدم الأمر النظامي كبديل عند عدم توفر الحزمة.
    }

    return 'ffprobe';
}

function runProcess(binary, args, options = {}) {
    const timeoutMs = Number(options.timeoutMs) || DEFAULT_FFMPEG_TIMEOUT_MS;
    const maxOutputBytes = Number(options.maxOutputBytes) || 16384;

    return new Promise((resolve, reject) => {
        let child;

        try {
            child = spawn(binary, args, {
                windowsHide: true,
                stdio: ['ignore', 'pipe', 'pipe']
            });
        } catch (error) {
            reject(new TranscriptionError('تعذر تشغيل أداة معالجة الصوت على الخادم.', {
                statusCode: 503,
                code: 'FFMPEG_SPAWN_FAILED',
                cause: error
            }));
            return;
        }

        let stdout = '';
        let stderr = '';
        let settled = false;
        let timedOut = false;

        const timer = setTimeout(() => {
            timedOut = true;
            try {
                child.kill('SIGKILL');
            } catch (error) {
                // لا شيء إضافي مطلوب؛ سيُغلق العملية أو تُنهيها المنصة.
            }
        }, timeoutMs);

        child.stdout.on('data', chunk => {
            if (stdout.length < maxOutputBytes) {
                stdout += chunk.toString('utf8');
                if (stdout.length > maxOutputBytes) {
                    stdout = stdout.slice(0, maxOutputBytes);
                }
            }
        });

        child.stderr.on('data', chunk => {
            stderr += chunk.toString('utf8');
            if (stderr.length > maxOutputBytes) {
                stderr = stderr.slice(-maxOutputBytes);
            }
        });

        child.on('error', error => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timer);

            if (error && error.code === 'ENOENT') {
                reject(new TranscriptionError('خدمة معالجة الصوت (FFmpeg) غير مثبتة أو غير متوفرة على الخادم.', {
                    statusCode: 503,
                    code: 'FFMPEG_NOT_FOUND',
                    cause: error
                }));
                return;
            }

            reject(new TranscriptionError('تعذر تشغيل أداة معالجة الصوت على الخادم.', {
                statusCode: 503,
                code: 'FFMPEG_SPAWN_FAILED',
                cause: error
            }));
        });

        child.on('close', code => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timer);

            if (timedOut) {
                reject(new TranscriptionError('انتهت مهلة معالجة الصوت.', {
                    statusCode: 504,
                    code: 'FFMPEG_TIMEOUT'
                }));
                return;
            }

            if (code !== 0) {
                const detail = stderr.trim().split(/\r?\n/).slice(-3).join(' | ');
                reject(new TranscriptionError('تعذرت معالجة الملف الصوتي. تأكد من أن الملف سليم وصيغته مدعومة.', {
                    statusCode: 502,
                    code: 'FFMPEG_FAILED',
                    cause: new Error(detail || `exit code ${code}`)
                }));
                return;
            }

            resolve({ stdout, stderr });
        });
    });
}

const verifiedBinaries = new Map();

async function ensureBinaryReady(binary, label) {
    if (!verifiedBinaries.has(binary)) {
        const verification = runProcess(binary, ['-version'], { timeoutMs: 15000 })
            .catch(error => {
                verifiedBinaries.delete(binary);
                throw new TranscriptionError(`خدمة ${label} غير متوفرة على الخادم.`, {
                    statusCode: 503,
                    code: 'FFMPEG_NOT_AVAILABLE',
                    cause: error
                });
            });

        verifiedBinaries.set(binary, verification);
    }

    return verifiedBinaries.get(binary);
}

async function probeDurationSeconds(filePath, options = {}) {
    const ffprobePath = resolveFfprobePath(options.ffprobePath);
    await ensureBinaryReady(ffprobePath, 'ffprobe');

    const attempts = [
        ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', filePath],
        ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=duration', '-of', 'default=noprint_wrappers=1:nokey=1', filePath]
    ];

    for (const args of attempts) {
        try {
            const result = await runProcess(ffprobePath, args, { timeoutMs: 60000 });
            const value = Number.parseFloat(String(result.stdout).trim());
            if (Number.isFinite(value) && value > 0) {
                return value;
            }
        } catch (error) {
            // نجرّب المصدر التالي قبل إعلان الفشل.
        }
    }

    throw new TranscriptionError('تعذر قراءة مدة الملف الصوتي.', {
        statusCode: 502,
        code: 'AUDIO_DURATION_UNAVAILABLE'
    });
}

function buildChunkPlan(durationSeconds, options = {}) {
    const duration = Number(durationSeconds);
    const chunkSeconds = Number(options.chunkSeconds) || DEFAULT_CHUNK_SECONDS;
    const overlapSeconds = Number.isFinite(Number(options.overlapSeconds))
        ? Math.max(0, Number(options.overlapSeconds))
        : DEFAULT_OVERLAP_SECONDS;

    if (!Number.isFinite(duration) || duration <= 0) {
        return [];
    }

    const totalChunks = Math.max(1, Math.ceil(duration / chunkSeconds));
    const chunks = [];

    for (let index = 0; index < totalChunks; index += 1) {
        const start = index * chunkSeconds;
        const end = Math.min(duration, (index + 1) * chunkSeconds + overlapSeconds);
        const length = end - start;

        if (length <= 0) {
            continue;
        }

        if (index > 0 && length <= overlapSeconds) {
            // المقطع السابق يغطي هذه المنطقة بالكامل عبر التداخل.
            continue;
        }

        chunks.push({
            index: chunks.length,
            start,
            end,
            length
        });
    }

    return chunks;
}

function getBytesPerSecond(bitrateKbps) {
    const kbps = Number(bitrateKbps) > 0 ? Number(bitrateKbps) : DEFAULT_BITRATE_KBPS;
    return (kbps * 1000) / 8;
}

function computeInitialChunkSeconds(options = {}) {
    const maxChunkBytes = Math.max(1, Number(options.maxChunkBytes) || DEFAULT_MAX_CHUNK_BYTES);
    const bitrateKbps = Number(options.bitrateKbps) || DEFAULT_BITRATE_KBPS;
    const overlapSeconds = Number.isFinite(Number(options.overlapSeconds))
        ? Math.max(0, Number(options.overlapSeconds))
        : DEFAULT_OVERLAP_SECONDS;
    const maxChunkSeconds = Number(options.maxChunkSeconds) > 0
        ? Number(options.maxChunkSeconds)
        : DEFAULT_MAX_CHUNK_SECONDS;
    const utilization = Number(options.utilization) > 0
        ? Number(options.utilization)
        : DEFAULT_CHUNK_SIZE_UTILIZATION;

    const bytesPerSecond = getBytesPerSecond(bitrateKbps);
    const overlapBytes = overlapSeconds * bytesPerSecond;
    const usableBytes = Math.max(0, maxChunkBytes * utilization - overlapBytes);
    const sizeBasedSeconds = Math.floor(usableBytes / bytesPerSecond);
    const durationBasedSeconds = Math.max(
        MIN_CHUNK_SECONDS,
        Math.floor(maxChunkSeconds - overlapSeconds)
    );

    return Math.max(MIN_CHUNK_SECONDS, Math.min(sizeBasedSeconds, durationBasedSeconds));
}

function computeReducedChunkSeconds(currentSeconds, actualBytes, maxChunkBytes) {
    const current = Math.max(MIN_CHUNK_SECONDS, Math.floor(Number(currentSeconds) || MIN_CHUNK_SECONDS));
    const bytes = Math.max(1, Number(actualBytes) || 0);
    const limit = Math.max(1, Number(maxChunkBytes) || DEFAULT_MAX_CHUNK_BYTES);
    const ratio = limit / bytes;
    const next = Math.floor(current * ratio * CHUNK_RESPLIT_SAFETY);

    return Math.max(MIN_CHUNK_SECONDS, Math.min(next, current - 1));
}

function estimateTotalChunks(chunkNumber, cursor, durationSeconds, coreSeconds) {
    const remaining = Math.max(0, Number(durationSeconds) - Number(cursor));
    const core = Math.max(MIN_CHUNK_SECONDS, Number(coreSeconds) || MIN_CHUNK_SECONDS);
    const remainingChunks = Math.ceil(remaining / core);

    return Math.max(chunkNumber, chunkNumber - 1 + remainingChunks);
}

async function normalizeAudio(inputPath, outputPath, options = {}) {
    const ffmpegPath = resolveFfmpegPath(options.ffmpegPath);
    await ensureBinaryReady(ffmpegPath, 'FFmpeg');

    const bitrateKbps = Number(options.bitrateKbps) || DEFAULT_BITRATE_KBPS;
    const args = [
        '-nostdin',
        '-hide_banner',
        '-loglevel', 'error',
        '-y',
        '-i', inputPath,
        '-map', '0:a:0',
        '-vn',
        '-ac', '1',
        '-ar', '16000',
        '-c:a', 'libmp3lame',
        '-b:a', `${bitrateKbps}k`,
        '-f', 'mp3',
        outputPath
    ];

    try {
        await runProcess(ffmpegPath, args, {
            timeoutMs: Number(options.timeoutMs) || DEFAULT_NORMALIZE_TIMEOUT_MS
        });
    } catch (error) {
        const detail = String(error && error.cause && error.cause.message ? error.cause.message : '').toLowerCase();
        if (
            error instanceof TranscriptionError &&
            error.statusCode === 502 &&
            (
                detail.includes('does not contain any stream') ||
                detail.includes('invalid data found') ||
                detail.includes('could not find codec') ||
                detail.includes('decoding failed')
            )
        ) {
            throw new TranscriptionError('تعذر قراءة الملف الصوتي. تأكد من أن الصيغة مدعومة وأن الملف غير تالف.', {
                statusCode: 415,
                code: 'AUDIO_FORMAT_UNSUPPORTED',
                cause: error
            });
        }
        throw error;
    }

    const stat = await fsp.stat(outputPath);
    if (!stat.size) {
        throw new TranscriptionError('الملف الصوتي الناتج فارغ.', {
            statusCode: 502,
            code: 'EMPTY_NORMALIZED_AUDIO'
        });
    }

    return stat.size;
}

async function extractChunk(normalizedPath, outputPath, chunk, options = {}) {
    const ffmpegPath = resolveFfmpegPath(options.ffmpegPath);

    const args = [
        '-nostdin',
        '-hide_banner',
        '-loglevel', 'error',
        '-y',
        '-ss', String(chunk.start),
        '-t', String(chunk.length),
        '-i', normalizedPath,
        '-c', 'copy',
        '-avoid_negative_ts', 'make_zero',
        outputPath
    ];

    await runProcess(ffmpegPath, args, {
        timeoutMs: Number(options.timeoutMs) || DEFAULT_FFMPEG_TIMEOUT_MS
    });

    const stat = await fsp.stat(outputPath);
    if (!stat.size) {
        throw new TranscriptionError(`تعذر إنشاء المقطع رقم ${chunk.index + 1} من الصوت.`, {
            statusCode: 502,
            code: 'EMPTY_AUDIO_CHUNK',
            chunkIndex: chunk.index + 1
        });
    }

    return stat.size;
}

class SlidingWindowRateLimiter {
    constructor(options = {}) {
        this.maxRequests = Math.max(1, Number(options.maxRequests) || DEFAULT_MAX_REQUESTS_PER_MINUTE);
        this.windowMs = Math.max(1, Number(options.windowMs) || DEFAULT_RATE_LIMIT_WINDOW_MS);
        this.now = typeof options.now === 'function' ? options.now : () => Date.now();
        this.sleep = typeof options.sleep === 'function' ? options.sleep : defaultSleep;
        this.timestamps = [];
        this._chain = Promise.resolve();
    }

    acquire() {
        const run = this._chain.then(() => this._acquire());
        this._chain = run.catch(() => {});
        return run;
    }

    async _acquire() {
        while (true) {
            const current = this.now();
            this.timestamps = this.timestamps.filter(timestamp => current - timestamp < this.windowMs);

            if (this.timestamps.length < this.maxRequests) {
                this.timestamps.push(current);
                return;
            }

            const waitMs = Math.max(1, this.windowMs - (current - this.timestamps[0]) + 5);
            await this.sleep(waitMs);
        }
    }
}

let sharedLimiter = null;
let sharedLimiterKey = '';

function getSharedLimiter(maxRequests, windowMs) {
    const key = `${maxRequests}:${windowMs}`;

    if (!sharedLimiter || sharedLimiterKey !== key) {
        sharedLimiter = new SlidingWindowRateLimiter({
            maxRequests,
            windowMs
        });
        sharedLimiterKey = key;
    }

    return sharedLimiter;
}

function parseRetryAfter(value) {
    if (value === null || value === undefined || value === '') {
        return null;
    }

    const numeric = Number(value);
    if (Number.isFinite(numeric) && numeric >= 0) {
        return Math.ceil(numeric);
    }

    const dateMs = Date.parse(String(value));
    if (Number.isFinite(dateMs)) {
        return Math.max(0, Math.ceil((dateMs - Date.now()) / 1000));
    }

    return null;
}

function createTimeoutSignal(timeoutMs) {
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
        return AbortSignal.timeout(timeoutMs);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    if (timer && typeof timer.unref === 'function') {
        timer.unref();
    }
    return controller.signal;
}

function extractTranscriptText(data) {
    if (!data) {
        return '';
    }

    if (typeof data.text === 'string') {
        return data.text.replace(/\u0000/g, '').trim();
    }

    if (typeof data.transcript === 'string') {
        return data.transcript.replace(/\u0000/g, '').trim();
    }

    return '';
}

function retryDelayMs(attempt, baseDelayMs) {
    return Math.max(0, Number(baseDelayMs) || 0) * Math.pow(2, attempt);
}

async function requestCohere(options) {
    const {
        buffer,
        mimeType,
        fileName,
        apiKey,
        fetchImpl,
        endpoint,
        model,
        requestTimeoutMs,
        maxRetries,
        retryBaseDelayMs,
        limiter,
        logger,
        chunkLabel
    } = options;

    if (!buffer || !buffer.length) {
        throw new TranscriptionError('الملف الصوتي فارغ.', {
            statusCode: 400,
            code: 'EMPTY_AUDIO'
        });
    }

    if (buffer.length > COHERE_HARD_MAX_BYTES) {
        throw new TranscriptionError(`حجم ${chunkLabel.label} يتجاوز الحد الأقصى لخدمة التفريغ.`, {
            statusCode: 502,
            code: 'AUDIO_CHUNK_TOO_LARGE',
            chunkIndex: chunkLabel.index
        });
    }

    let lastError = null;

    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
        await limiter.acquire();

        let response;

        try {
            const formData = new FormData();
            formData.append('model', model);
            formData.append('language', 'ar');
            formData.append('file', new Blob([buffer], { type: mimeType }), fileName);

            response = await fetchImpl(endpoint, {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${apiKey}`
                },
                body: formData,
                signal: createTimeoutSignal(requestTimeoutMs)
            });
        } catch (error) {
            const isTimeout = error && (error.name === 'TimeoutError' || error.name === 'AbortError');
            lastError = new TranscriptionError(
                isTimeout
                    ? `انتهت مهلة الاتصال بخدمة التفريغ أثناء ${chunkLabel.label}.`
                    : `تعذر الاتصال بخدمة التفريغ أثناء ${chunkLabel.label}.`,
                {
                    statusCode: isTimeout ? 504 : 502,
                    code: isTimeout ? 'COHERE_TIMEOUT' : 'COHERE_NETWORK',
                    chunkIndex: chunkLabel.index,
                    cause: error
                }
            );

            if (attempt < maxRetries) {
                await defaultSleep(retryDelayMs(attempt, retryBaseDelayMs));
                continue;
            }

            throw lastError;
        }

        const responseBody = await response.text();
        let data = null;

        try {
            data = responseBody ? JSON.parse(responseBody) : null;
        } catch (error) {
            data = null;
        }

        if (response.ok) {
            const text = extractTranscriptText(data);

            if (!text) {
                throw new TranscriptionError(`لم يتم استخراج نص من ${chunkLabel.label}.`, {
                    statusCode: 502,
                    code: 'EMPTY_TRANSCRIPT',
                    chunkIndex: chunkLabel.index
                });
            }

            return text;
        }

        if (response.status === 429) {
            const retryAfter = parseRetryAfter(response.headers.get('retry-after'));
            lastError = new TranscriptionError(`خدمة التفريغ مشغولة حالياً أثناء ${chunkLabel.label}.`, {
                statusCode: 429,
                code: 'COHERE_RATE_LIMITED',
                chunkIndex: chunkLabel.index,
                retryAfter
            });

            if (attempt < maxRetries) {
                const waitMs = retryAfter !== null
                    ? Math.min(retryAfter * 1000, 60000)
                    : retryDelayMs(attempt, retryBaseDelayMs);

                if (logger && typeof logger.warn === 'function') {
                    logger.warn('Cohere rate limit، سيتم إعادة المحاولة:', {
                        chunk: chunkLabel.index,
                        waitMs
                    });
                }

                await defaultSleep(waitMs);
                continue;
            }

            throw lastError;
        }

        if (response.status >= 500) {
            lastError = new TranscriptionError(`تعذر الحصول على النص من خدمة التفريغ أثناء ${chunkLabel.label}.`, {
                statusCode: 502,
                code: 'COHERE_SERVER_ERROR',
                chunkIndex: chunkLabel.index,
                cause: new Error(`HTTP ${response.status}`)
            });

            if (attempt < maxRetries) {
                await defaultSleep(retryDelayMs(attempt, retryBaseDelayMs));
                continue;
            }

            throw lastError;
        }

        throw new TranscriptionError(`رفضت خدمة التفريغ الطلب أثناء ${chunkLabel.label}.`, {
            statusCode: 502,
            code: 'COHERE_REQUEST_REJECTED',
            chunkIndex: chunkLabel.index,
            cause: new Error(`HTTP ${response.status}`)
        });
    }

    throw lastError || new TranscriptionError('تعذر إتمام طلب التفريغ الصوتي.', {
        statusCode: 502,
        code: 'COHERE_UNKNOWN_ERROR',
        chunkIndex: chunkLabel.index
    });
}

function normalizeArabicForMatch(value) {
    return String(value || '')
        .replace(/[\u0610-\u061A\u064B-\u065F\u0670\u06D6-\u06ED]/g, '')
        .replace(/\u0640/g, '')
        .replace(/[\u200E\u200F\u202A-\u202E]/g, '')
        .replace(/[أإآٱ]/g, 'ا')
        .replace(/ى/g, 'ي')
        .replace(/ة/g, 'ه')
        .replace(/ؤ/g, 'و')
        .replace(/ئ/g, 'ي')
        .replace(/[^\p{L}\p{N}]+/gu, '')
        .toLowerCase();
}

function tokenizeWithNormalized(text) {
    return String(text || '')
        .split(/\s+/)
        .filter(Boolean)
        .map(raw => ({
            raw,
            normalized: normalizeArabicForMatch(raw)
        }));
}

function stripOverlap(previousText, currentText, options = {}) {
    const minWords = Math.max(1, Number(options.minWords) || MIN_OVERLAP_WORDS);
    const maxWords = Math.max(minWords, Number(options.maxWords) || MAX_OVERLAP_WORDS);
    const current = String(currentText || '').trim();

    if (!current) {
        return { text: '', removedWords: 0 };
    }

    const previousTokens = tokenizeWithNormalized(previousText)
        .filter(token => token.normalized)
        .slice(-(maxWords * 2));

    if (previousTokens.length < minWords) {
        return { text: current, removedWords: 0 };
    }

    const currentTokens = tokenizeWithNormalized(current);
    const currentMatchedTokens = currentTokens.filter(token => token.normalized);

    if (currentMatchedTokens.length < minWords) {
        return { text: current, removedWords: 0 };
    }

    const previousNormalized = previousTokens.map(token => token.normalized);
    const currentNormalized = currentMatchedTokens.map(token => token.normalized);
    const maxComparable = Math.min(maxWords, previousNormalized.length, currentNormalized.length);

    for (let words = maxComparable; words >= minWords; words -= 1) {
        const previousSuffix = previousNormalized.slice(-words).join(' ');
        const currentPrefix = currentNormalized.slice(0, words).join(' ');

        if (previousSuffix !== currentPrefix) {
            continue;
        }

        const lastMatchedToken = currentMatchedTokens[words - 1];
        const cutIndex = currentTokens.indexOf(lastMatchedToken);

        if (cutIndex === -1) {
            continue;
        }

        const remaining = currentTokens
            .slice(cutIndex + 1)
            .map(token => token.raw)
            .join(' ')
            .trim();

        return {
            text: remaining,
            removedWords: words
        };
    }

    return { text: current, removedWords: 0 };
}

function getSafeExtension(fileName, mimeType) {
    const extension = path.extname(String(fileName || '')).replace('.', '').toLowerCase();

    if (/^[a-z0-9]{1,5}$/.test(extension)) {
        return extension === 'mpeg' ? 'mp3' : extension;
    }

    const normalizedMime = String(mimeType || '').split(';')[0].trim().toLowerCase();
    const extensionByMime = {
        'audio/flac': 'flac',
        'audio/x-flac': 'flac',
        'audio/mpeg': 'mp3',
        'audio/mp3': 'mp3',
        'audio/mpeg3': 'mp3',
        'audio/x-mpeg-3': 'mp3',
        'audio/ogg': 'ogg',
        'audio/oga': 'ogg',
        'audio/opus': 'ogg',
        'audio/wav': 'wav',
        'audio/wave': 'wav',
        'audio/x-wav': 'wav',
        'audio/webm': 'webm',
        'audio/mp4': 'm4a',
        'audio/x-m4a': 'm4a',
        'audio/aac': 'aac'
    };

    return extensionByMime[normalizedMime] || 'bin';
}

async function safeUnlink(filePath, logger) {
    try {
        await fsp.unlink(filePath);
    } catch (error) {
        if (error && error.code !== 'ENOENT' && logger && typeof logger.warn === 'function') {
            logger.warn('تعذر حذف ملف مؤقت:', error.message);
        }
    }
}

function emitProgress(onProgress, event, logger) {
    if (typeof onProgress !== 'function') {
        return;
    }

    try {
        onProgress(event);
    } catch (error) {
        if (logger && typeof logger.warn === 'function') {
            logger.warn('تعذر تحديث حالة التفريغ:', error.message);
        }
    }
}

async function transcribeAudio(options = {}) {
    let inputBuffer = options.fileBuffer;

    if (!inputBuffer || !inputBuffer.length) {
        throw new TranscriptionError('ملف التسجيل الصوتي غير متوفر أو فارغ.', {
            statusCode: 404,
            code: 'EMPTY_AUDIO'
        });
    }

    if (!Buffer.isBuffer(inputBuffer)) {
        inputBuffer = Buffer.from(inputBuffer);
    }

    const apiKey = options.apiKey;
    if (!apiKey) {
        throw new TranscriptionError('خدمة التفريغ الصوتي غير مهيأة على الخادم.', {
            statusCode: 500,
            code: 'COHERE_NOT_CONFIGURED'
        });
    }

    const logger = options.logger || console;
    const fetchImpl = options.fetchImpl || globalThis.fetch;
    if (typeof fetchImpl !== 'function') {
        throw new TranscriptionError('خدمة التفريغ الصوتي غير متوفرة على الخادم.', {
            statusCode: 500,
            code: 'FETCH_UNAVAILABLE'
        });
    }

    const maxChunkBytes = Math.min(
        Number(options.maxChunkBytes) || DEFAULT_MAX_CHUNK_BYTES,
        COHERE_HARD_MAX_BYTES
    );
    const maxChunkSeconds = Number(options.maxChunkSeconds) > 0
        ? Number(options.maxChunkSeconds)
        : DEFAULT_MAX_CHUNK_SECONDS;
    const chunkSizeUtilization = Number(options.chunkSizeUtilization) > 0
        ? Number(options.chunkSizeUtilization)
        : DEFAULT_CHUNK_SIZE_UTILIZATION;
    const overlapSeconds = Number.isFinite(Number(options.overlapSeconds))
        ? Math.max(0, Number(options.overlapSeconds))
        : DEFAULT_OVERLAP_SECONDS;
    const bitrateKbps = Number(options.bitrateKbps) || DEFAULT_BITRATE_KBPS;

    if (maxChunkSeconds <= overlapSeconds) {
        throw new TranscriptionError('إعدادات تقسيم الصوت غير صالحة: حد المدة يجب أن يتجاوز التداخل.', {
            statusCode: 500,
            code: 'INVALID_CHUNK_CONFIGURATION'
        });
    }
    const maxRequestsPerMinute = Number(options.maxRequestsPerMinute) || DEFAULT_MAX_REQUESTS_PER_MINUTE;
    const rateLimitWindowMs = Number(options.rateLimitWindowMs) || DEFAULT_RATE_LIMIT_WINDOW_MS;
    const maxRetries = Number.isFinite(Number(options.maxRetries))
        ? Math.max(0, Number(options.maxRetries))
        : DEFAULT_MAX_RETRIES;
    const retryBaseDelayMs = Number.isFinite(Number(options.retryBaseDelayMs))
        ? Math.max(0, Number(options.retryBaseDelayMs))
        : DEFAULT_RETRY_BASE_DELAY_MS;
    const requestTimeoutMs = Number(options.requestTimeoutMs) || DEFAULT_REQUEST_TIMEOUT_MS;
    const limiter = options.limiter || getSharedLimiter(maxRequestsPerMinute, rateLimitWindowMs);

    const cohereEndpoint = options.cohereEndpoint || process.env.COHERE_TRANSCRIBE_URL || DEFAULT_COHERE_URL;
    const cohereModel = options.cohereModel || process.env.COHERE_TRANSCRIBE_MODEL || DEFAULT_COHERE_MODEL;

    const directEligible = Boolean(options.directEligible);
    const directMimeType = options.directMimeType || options.mimeType || 'audio/mpeg';
    const directFileName = options.directFileName || 'lecture-audio.mp3';

    if (directEligible && inputBuffer.length <= maxChunkBytes) {
        const transcript = await requestCohere({
            buffer: inputBuffer,
            mimeType: directMimeType,
            fileName: directFileName,
            apiKey,
            fetchImpl,
            endpoint: cohereEndpoint,
            model: cohereModel,
            requestTimeoutMs,
            maxRetries,
            retryBaseDelayMs,
            limiter,
            logger,
            chunkLabel: {
                index: null,
                label: 'التسجيل الصوتي'
            }
        });

        return {
            transcript,
            chunks: 1,
            split: false,
            mode: 'direct',
            durationSeconds: null,
            normalizedBytes: null
        };
    }

    const tempRoot = options.tempRoot || os.tmpdir();
    let tempDir = null;

    try {
        try {
            await fsp.mkdir(tempRoot, { recursive: true });
            tempDir = await fsp.mkdtemp(path.join(tempRoot, TEMP_PREFIX));
        } catch (error) {
            throw new TranscriptionError('تعذر إنشاء مساحة عمل مؤقتة لمعالجة الصوت.', {
                statusCode: 500,
                code: 'TEMP_DIR_FAILED',
                cause: error
            });
        }

        const inputPath = path.join(tempDir, `input.${getSafeExtension(options.fileName, options.mimeType)}`);

        try {
            await fsp.writeFile(inputPath, inputBuffer);
        } catch (error) {
            throw new TranscriptionError('تعذر تجهيز نسخة مؤقتة من التسجيل الصوتي.', {
                statusCode: 500,
                code: 'TEMP_WRITE_FAILED',
                cause: error
            });
        }

        inputBuffer = null;
        options.fileBuffer = null;

        if (typeof options.releaseInputBuffer === 'function') {
            try {
                options.releaseInputBuffer();
            } catch (error) {
                // لا نُفشل العملية بسبب تعذر تحرير المرجع.
            }
        }

        const normalizedPath = path.join(tempDir, 'normalized.mp3');
        const normalizedBytes = await normalizeAudio(inputPath, normalizedPath, {
            ffmpegPath: options.ffmpegPath,
            bitrateKbps,
            timeoutMs: options.normalizeTimeoutMs
        });

        const durationSeconds = await probeDurationSeconds(normalizedPath, {
            ffprobePath: options.ffprobePath
        });

        const initialCoreSeconds = computeInitialChunkSeconds({
            maxChunkBytes,
            bitrateKbps,
            overlapSeconds,
            maxChunkSeconds,
            utilization: chunkSizeUtilization
        });

        const singleChunkEligible = normalizedBytes <= maxChunkBytes
            && durationSeconds <= maxChunkSeconds;
        const plannedChunks = singleChunkEligible
            ? 1
            : estimateTotalChunks(1, 0, durationSeconds, initialCoreSeconds);

        emitProgress(options.onProgress, {
            type: 'normalized',
            durationSeconds,
            bytes: normalizedBytes,
            plannedChunks
        }, logger);

        const parts = [];
        let previousRawText = '';
        let requestCount = 0;

        if (singleChunkEligible) {
            const normalizedBuffer = await fsp.readFile(normalizedPath);

            const text = await requestCohere({
                buffer: normalizedBuffer,
                mimeType: 'audio/mpeg',
                fileName: 'lecture-audio.mp3',
                apiKey,
                fetchImpl,
                endpoint: cohereEndpoint,
                model: cohereModel,
                requestTimeoutMs,
                maxRetries,
                retryBaseDelayMs,
                limiter,
                logger,
                chunkLabel: {
                    index: null,
                    label: 'التسجيل الصوتي'
                }
            });

            parts.push(text);
            requestCount = 1;

            emitProgress(options.onProgress, {
                type: 'chunk-done',
                index: 1,
                total: 1,
                characters: text.length,
                removedWords: 0
            }, logger);
        } else {
            let coreSeconds = initialCoreSeconds;
            let cursor = 0;
            let chunkNumber = 1;
            let resplitAttempt = 0;
            let estimatedTotal = estimateTotalChunks(chunkNumber, cursor, durationSeconds, coreSeconds);

            while (cursor < durationSeconds) {
                const remaining = durationSeconds - cursor;

                if (remaining <= overlapSeconds) {
                    // المقطع السابق يغطي هذه المنطقة بالكامل عبر التداخل.
                    break;
                }

                const effectiveCoreSeconds = Math.min(coreSeconds, remaining);
                const end = Math.min(durationSeconds, cursor + effectiveCoreSeconds + overlapSeconds);
                const length = end - cursor;
                const chunkPath = path.join(tempDir, `chunk-${String(chunkNumber).padStart(3, '0')}.mp3`);

                try {
                    const chunkBytes = await extractChunk(normalizedPath, chunkPath, {
                        index: chunkNumber - 1,
                        start: cursor,
                        end,
                        length
                    }, {
                        ffmpegPath: options.ffmpegPath,
                        timeoutMs: options.chunkTimeoutMs
                    });

                    if (chunkBytes > maxChunkBytes) {
                        const nextCoreSeconds = computeReducedChunkSeconds(
                            coreSeconds,
                            chunkBytes,
                            maxChunkBytes
                        );

                        if (nextCoreSeconds >= coreSeconds || coreSeconds <= MIN_CHUNK_SECONDS) {
                            throw new TranscriptionError(
                                `تعذر تقسيم المقطع رقم ${chunkNumber} عند الثانية ${Math.floor(cursor)} إلى حجم لا يتجاوز ${(maxChunkBytes / (1024 * 1024)).toFixed(2)} ميجابايت.`,
                                {
                                    statusCode: 502,
                                    code: 'CHUNK_SIZE_UNSPLITTABLE',
                                    chunkIndex: chunkNumber
                                }
                            );
                        }

                        resplitAttempt += 1;

                        emitProgress(options.onProgress, {
                            type: 'chunk-resplit',
                            index: chunkNumber,
                            attempt: resplitAttempt,
                            start: cursor,
                            bytes: chunkBytes,
                            maxBytes: maxChunkBytes,
                            previousCoreSeconds: coreSeconds,
                            nextCoreSeconds
                        }, logger);

                        coreSeconds = nextCoreSeconds;
                        estimatedTotal = estimateTotalChunks(
                            chunkNumber,
                            cursor,
                            durationSeconds,
                            coreSeconds
                        );
                        continue;
                    }

                    emitProgress(options.onProgress, {
                        type: 'chunk',
                        index: chunkNumber,
                        total: estimatedTotal,
                        start: cursor,
                        end,
                        coreSeconds: effectiveCoreSeconds,
                        bytes: chunkBytes
                    }, logger);

                    const chunkBuffer = await fsp.readFile(chunkPath);
                    const rawText = await requestCohere({
                        buffer: chunkBuffer,
                        mimeType: 'audio/mpeg',
                        fileName: `lecture-audio-part-${String(chunkNumber).padStart(3, '0')}.mp3`,
                        apiKey,
                        fetchImpl,
                        endpoint: cohereEndpoint,
                        model: cohereModel,
                        requestTimeoutMs,
                        maxRetries,
                        retryBaseDelayMs,
                        limiter,
                        logger,
                        chunkLabel: {
                            index: chunkNumber,
                            label: `المقطع رقم ${chunkNumber} من ${estimatedTotal}`
                        }
                    });

                    const deduped = stripOverlap(previousRawText, rawText);
                    previousRawText = rawText;

                    if (deduped.text) {
                        parts.push(deduped.text);
                    } else if (logger && typeof logger.warn === 'function') {
                        logger.warn('تم تجاهل نص مقطع يقع بالكامل داخل التداخل:', {
                            chunk: chunkNumber
                        });
                    }

                    requestCount += 1;

                    emitProgress(options.onProgress, {
                        type: 'chunk-done',
                        index: chunkNumber,
                        total: estimatedTotal,
                        characters: rawText.length,
                        removedWords: deduped.removedWords
                    }, logger);

                    cursor += effectiveCoreSeconds;
                    chunkNumber += 1;
                    resplitAttempt = 0;
                    estimatedTotal = estimateTotalChunks(
                        chunkNumber,
                        cursor,
                        durationSeconds,
                        coreSeconds
                    );
                } catch (error) {
                    if (error instanceof TranscriptionError) {
                        if (!error.chunkIndex) {
                            error.chunkIndex = chunkNumber;
                        }

                        if (!String(error.message).includes('المقطع')) {
                            error.message = `تعذر تجهيز المقطع رقم ${chunkNumber} من ${estimatedTotal}: ${error.message}`;
                        }

                        throw error;
                    }

                    throw new TranscriptionError(`تعذر معالجة المقطع رقم ${chunkNumber} من ${estimatedTotal}.`, {
                        statusCode: 500,
                        code: 'CHUNK_PROCESSING_FAILED',
                        chunkIndex: chunkNumber,
                        cause: error
                    });
                } finally {
                    await safeUnlink(chunkPath, logger);
                }
            }
        }

        const transcript = parts.join('\n\n').trim();

        if (!transcript) {
            throw new TranscriptionError('لم يتم استخراج نص من التسجيل الصوتي.', {
                statusCode: 502,
                code: 'EMPTY_TRANSCRIPT'
            });
        }

        return {
            transcript,
            chunks: requestCount,
            split: requestCount > 1,
            mode: 'ffmpeg',
            durationSeconds,
            normalizedBytes
        };
    } finally {
        inputBuffer = null;

        if (tempDir) {
            try {
                await fsp.rm(tempDir, { recursive: true, force: true });
            } catch (error) {
                if (logger && typeof logger.warn === 'function') {
                    logger.warn('تعذر حذف مجلد التفريغ المؤقت:', error.message);
                }
            }
        }
    }
}

module.exports = {
    transcribeAudio,
    buildChunkPlan,
    stripOverlap,
    normalizeArabicForMatch,
    SlidingWindowRateLimiter,
    TranscriptionError,
    resolveFfmpegPath,
    resolveFfprobePath,
    DEFAULT_CHUNK_SECONDS,
    DEFAULT_OVERLAP_SECONDS,
    DEFAULT_BITRATE_KBPS,
    DEFAULT_MAX_CHUNK_BYTES,
    DEFAULT_MAX_CHUNK_SECONDS,
    DEFAULT_CHUNK_SIZE_UTILIZATION,
    MIN_CHUNK_SECONDS,
    DEFAULT_MAX_REQUESTS_PER_MINUTE,
    DEFAULT_RATE_LIMIT_WINDOW_MS,
    COHERE_HARD_MAX_BYTES,
    computeInitialChunkSeconds,
    computeReducedChunkSeconds,
    estimateTotalChunks
};
