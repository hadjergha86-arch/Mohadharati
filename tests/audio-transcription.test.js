'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = fs.promises;
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const ffmpegPath = require('ffmpeg-static');

const {
    transcribeAudio,
    buildChunkPlan,
    stripOverlap,
    normalizeArabicForMatch,
    SlidingWindowRateLimiter,
    TranscriptionError,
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
} = require('../audio-transcription');

function delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function runCommand(binary, args) {
    return new Promise((resolve, reject) => {
        const child = spawn(binary, args, { windowsHide: true });
        let stderr = '';

        child.stderr.on('data', chunk => {
            stderr += chunk.toString('utf8');
        });

        child.on('error', reject);
        child.on('close', code => {
            if (code === 0) {
                resolve();
            } else {
                reject(new Error(stderr || `exit code ${code}`));
            }
        });
    });
}

async function makeTempRoot() {
    return fsp.mkdtemp(path.join(os.tmpdir(), 'mohadarati-test-'));
}

async function removeTempRoot(root) {
    await fsp.rm(root, { recursive: true, force: true });
}

async function listDirectory(root) {
    try {
        return await fsp.readdir(root);
    } catch (error) {
        if (error && error.code === 'ENOENT') {
            return [];
        }
        throw error;
    }
}

async function generateAudio(filePath, options = {}) {
    const seconds = options.seconds || 5;
    const format = options.format || 'wav';
    const sampleRate = options.sampleRate || 44100;
    const channels = options.channels || 1;
    const args = [
        '-nostdin',
        '-hide_banner',
        '-loglevel', 'error',
        '-y',
        '-f', 'lavfi',
        '-i', `sine=frequency=440:sample_rate=${sampleRate}:duration=${seconds}`,
        '-ac', String(channels)
    ];

    if (format === 'webm') {
        args.push('-c:a', 'libopus', '-b:a', '32k');
    } else if (format === 'm4a') {
        args.push('-c:a', 'aac', '-b:a', '64k');
    } else if (format === 'mp3') {
        args.push('-c:a', 'libmp3lame', '-b:a', '64k');
    } else {
        args.push('-c:a', 'pcm_s16le');
    }

    args.push(filePath);
    await runCommand(ffmpegPath, args);
}

async function startFakeCohere(responder) {
    const requests = [];
    let inFlight = 0;
    let maxInFlight = 0;

    const server = http.createServer(async (req, res) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);

        try {
            const chunks = [];
            for await (const chunk of req) {
                chunks.push(chunk);
            }

            const body = Buffer.concat(chunks);
            const record = {
                index: requests.length,
                at: Date.now(),
                bytes: body.length,
                headers: req.headers
            };
            requests.push(record);

            const result = await responder({ index: record.index, record, body });
            const status = result.status || 200;
            const payload = Object.prototype.hasOwnProperty.call(result, 'json')
                ? result.json
                : { text: result.text || '' };
            const headers = {
                'content-type': 'application/json',
                ...(result.headers || {})
            };

            res.writeHead(status, headers);
            res.end(JSON.stringify(payload));
        } catch (error) {
            res.writeHead(500, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: error.message }));
        } finally {
            inFlight -= 1;
        }
    });

    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });

    const address = server.address();

    return {
        url: `http://127.0.0.1:${address.port}/v2/audio/transcriptions`,
        requests,
        get maxInFlight() {
            return maxInFlight;
        },
        close() {
            return new Promise((resolve, reject) => {
                server.close(error => (error ? reject(error) : resolve()));
            });
        }
    };
}

function createTestLimiter(overrides = {}) {
    return new SlidingWindowRateLimiter({
        maxRequests: 1000,
        windowMs: 1000,
        ...overrides
    });
}

function baseOptions(overrides = {}) {
    return {
        apiKey: 'test-key',
        fetchImpl: fetch,
        maxRetries: 0,
        retryBaseDelayMs: 10,
        requestTimeoutMs: 10000,
        limiter: createTestLimiter(),
        logger: {
            warn() {},
            log() {},
            error() {}
        },
        ...overrides
    };
}

test('buildChunkPlan يحافظ على الترتيب والتداخل وحدود الحجم', () => {
    const plan = buildChunkPlan(3600, {
        chunkSeconds: DEFAULT_CHUNK_SECONDS,
        overlapSeconds: DEFAULT_OVERLAP_SECONDS
    });

    assert.equal(plan.length, 4);
    assert.deepEqual(
        plan.map(chunk => [chunk.start, chunk.end]),
        [[0, 903], [900, 1803], [1800, 2703], [2700, 3600]]
    );

    for (const chunk of plan) {
        assert.ok(chunk.length <= DEFAULT_CHUNK_SECONDS + DEFAULT_OVERLAP_SECONDS);
        const estimatedBytes = chunk.length * (DEFAULT_BITRATE_KBPS * 1000 / 8);
        assert.ok(
            estimatedBytes < DEFAULT_MAX_CHUNK_BYTES,
            `المقطع ${chunk.index} تقديره ${estimatedBytes} بايت`
        );
    }

    assert.equal(buildChunkPlan(900.5, {
        chunkSeconds: 900,
        overlapSeconds: 3
    }).length, 1);

    assert.equal(buildChunkPlan(1803, {
        chunkSeconds: 900,
        overlapSeconds: 3
    }).length, 2);

    assert.equal(buildChunkPlan(1803.5, {
        chunkSeconds: 900,
        overlapSeconds: 3
    }).length, 3);

    assert.equal(DEFAULT_MAX_REQUESTS_PER_MINUTE, 5);
    assert.equal(DEFAULT_RATE_LIMIT_WINDOW_MS, 60000);
    assert.equal(COHERE_HARD_MAX_BYTES, 25 * 1024 * 1024);
});

test('stripOverlap يحذف التداخل المؤكد فقط ويحافظ على التكرار الحقيقي', () => {
    assert.deepEqual(
        stripOverlap('ألف باء جيم دال هاء', 'جيم دال هاء واو زاي'),
        { text: 'واو زاي', removedWords: 3 }
    );

    assert.deepEqual(
        stripOverlap('ألف باء جيم دال', 'جيم دال واو'),
        { text: 'جيم دال واو', removedWords: 0 }
    );

    assert.deepEqual(
        stripOverlap('نص سابق', 'كلمة جديدة نص سابق كلمة أخرى'),
        { text: 'كلمة جديدة نص سابق كلمة أخرى', removedWords: 0 }
    );

    assert.deepEqual(
        stripOverlap('الطالب مراجعة المحاضرة', 'الطّالب مُراجعة المحاضرة قبل الاختبار'),
        { text: 'قبل الاختبار', removedWords: 3 }
    );

    assert.deepEqual(
        stripOverlap('', 'أي نص'),
        { text: 'أي نص', removedWords: 0 }
    );

    assert.equal(normalizeArabicForMatch('الطّالبُ'), 'الطالب');
});

test('محدد المعدل يسمح بـ 5 طلبات في الدقيقة ثم ينتظر', async () => {
    let now = 0;
    const sleeps = [];

    const limiter = new SlidingWindowRateLimiter({
        maxRequests: 5,
        windowMs: 60000,
        now: () => now,
        sleep: async ms => {
            sleeps.push(ms);
            now += ms;
        }
    });

    for (let index = 0; index < 5; index += 1) {
        await limiter.acquire();
    }

    assert.equal(sleeps.length, 0);

    const before = now;
    await limiter.acquire();

    assert.equal(sleeps.length, 1);
    assert.ok(now - before >= 60000, `الانتظار كان ${now - before}ms`);
});

test('الملف الصغير المدعوم يُرسل مباشرة دون FFmpeg', async () => {
    const root = await makeTempRoot();
    const inputPath = path.join(root, 'small.wav');
    await generateAudio(inputPath, { seconds: 1, format: 'wav' });

    const buffer = await fsp.readFile(inputPath);
    const originalCopy = Buffer.from(buffer);
    const fake = await startFakeCohere(() => ({ text: 'نص صغير مباشر' }));

    try {
        const result = await transcribeAudio({
            ...baseOptions({ cohereEndpoint: fake.url }),
            fileBuffer: buffer,
            fileName: 'small.wav',
            mimeType: 'audio/wav',
            directEligible: true,
            directFileName: 'lecture-audio.wav',
            directMimeType: 'audio/wav',
            ffmpegPath: 'definitely-not-a-real-ffmpeg-binary',
            tempRoot: root
        });

        assert.equal(result.mode, 'direct');
        assert.equal(result.chunks, 1);
        assert.equal(result.split, false);
        assert.equal(result.transcript, 'نص صغير مباشر');
        assert.equal(fake.requests.length, 1);
        assert.deepEqual(buffer, originalCopy);
        assert.deepEqual(await listDirectory(root), ['small.wav']);
    } finally {
        await fake.close();
        await removeTempRoot(root);
    }
});

test('الملف الكبير يُطبّع ويُقسّم ويعالج بالتتابع ويدمج النصوص', async () => {
    const root = await makeTempRoot();
    const inputPath = path.join(root, 'lecture.wav');
    await generateAudio(inputPath, { seconds: 12, format: 'wav' });

    const buffer = await fsp.readFile(inputPath);
    const originalCopy = Buffer.from(buffer);

    const responses = [
        'ألف باء جيم دال هاء',
        'جيم دال هاء واو زاي',
        'هاء واو زاي حاء طاء'
    ];

    const fake = await startFakeCohere(async ({ index }) => {
        await delay(20);
        return { text: responses[index] || '' };
    });

    const chunkEvents = [];

    try {
        const result = await transcribeAudio({
            ...baseOptions({ cohereEndpoint: fake.url }),
            fileBuffer: buffer,
            fileName: 'lecture.wav',
            mimeType: 'audio/wav',
            directEligible: false,
            maxChunkSeconds: 5,
            overlapSeconds: 1,
            maxChunkBytes: 100 * 1024,
            tempRoot: root,
            onProgress: event => {
                if (event && event.type === 'chunk') {
                    chunkEvents.push(event);
                }
            }
        });

        assert.equal(result.mode, 'ffmpeg');
        assert.equal(result.chunks, 3);
        assert.equal(result.split, true);
        assert.equal(
            result.transcript,
            'ألف باء جيم دال هاء\n\nواو زاي\n\nحاء طاء'
        );
        assert.equal(fake.requests.length, 3);
        assert.equal(fake.maxInFlight, 1);
        assert.equal(chunkEvents.length, 3);

        for (const event of chunkEvents) {
            assert.ok(
                event.bytes <= 100 * 1024,
                `المقطع ${event.index} حجمه ${event.bytes} بايت`
            );
        }

        assert.deepEqual(buffer, originalCopy);
        assert.deepEqual(await listDirectory(root), ['lecture.wav']);
    } finally {
        await fake.close();
        await removeTempRoot(root);
    }
});

test('فشل مقطع لا يُرجع نصاً جزئياً وينظّف الملفات المؤقتة', async () => {
    const root = await makeTempRoot();
    const inputPath = path.join(root, 'lecture.wav');
    await generateAudio(inputPath, { seconds: 12, format: 'wav' });

    const buffer = await fsp.readFile(inputPath);
    const fake = await startFakeCohere(({ index }) => {
        if (index === 1) {
            return { status: 500, json: { message: 'server error' } };
        }
        return { text: 'نص المقطع الأول' };
    });

    let savedTranscript = null;

    try {
        await assert.rejects(
            async () => {
                const result = await transcribeAudio({
                    ...baseOptions({ cohereEndpoint: fake.url }),
                    fileBuffer: buffer,
                    fileName: 'lecture.wav',
                    mimeType: 'audio/wav',
                    directEligible: false,
                    maxChunkSeconds: 5,
                    overlapSeconds: 1,
                    maxChunkBytes: 100 * 1024,
                    tempRoot: root
                });
                savedTranscript = result.transcript;
            },
            error => {
                assert.ok(error instanceof TranscriptionError);
                assert.equal(error.statusCode, 502);
                assert.equal(error.chunkIndex, 2);
                assert.match(error.message, /المقطع رقم 2/);
                return true;
            }
        );

        assert.equal(savedTranscript, null);
        assert.equal(fake.requests.length, 2);
        assert.deepEqual(await listDirectory(root), ['lecture.wav']);
    } finally {
        await fake.close();
        await removeTempRoot(root);
    }
});

test('استجابة 429 تُعاد المحاولة بعدها بنجاح', async () => {
    const root = await makeTempRoot();
    const inputPath = path.join(root, 'small.wav');
    await generateAudio(inputPath, { seconds: 1, format: 'wav' });

    const buffer = await fsp.readFile(inputPath);
    const fake = await startFakeCohere(({ index }) => {
        if (index === 0) {
            return {
                status: 429,
                headers: { 'retry-after': '0' },
                json: { message: 'rate limited' }
            };
        }
        return { text: 'نجح بعد إعادة المحاولة' };
    });

    try {
        const result = await transcribeAudio({
            ...baseOptions({
                cohereEndpoint: fake.url,
                maxRetries: 1
            }),
            fileBuffer: buffer,
            fileName: 'small.wav',
            mimeType: 'audio/wav',
            directEligible: true,
            directFileName: 'lecture-audio.wav',
            directMimeType: 'audio/wav',
            tempRoot: root
        });

        assert.equal(result.transcript, 'نجح بعد إعادة المحاولة');
        assert.equal(fake.requests.length, 2);
    } finally {
        await fake.close();
        await removeTempRoot(root);
    }
});

test('حد المعدل يعمل أثناء المعالجة الفعلية ويمنع التوازي', async () => {
    const root = await makeTempRoot();
    const inputPath = path.join(root, 'lecture.wav');
    await generateAudio(inputPath, { seconds: 12, format: 'wav' });

    const buffer = await fsp.readFile(inputPath);
    const fake = await startFakeCohere(async () => {
        await delay(20);
        return { text: 'نص مقطع' };
    });

    const limiter = new SlidingWindowRateLimiter({
        maxRequests: 2,
        windowMs: 300
    });

    try {
        const result = await transcribeAudio({
            ...baseOptions({
                cohereEndpoint: fake.url,
                limiter
            }),
            fileBuffer: buffer,
            fileName: 'lecture.wav',
            mimeType: 'audio/wav',
            directEligible: false,
            maxChunkSeconds: 5,
            overlapSeconds: 1,
            maxChunkBytes: 100 * 1024,
            tempRoot: root
        });

        assert.equal(fake.requests.length, 3);
        assert.equal(fake.maxInFlight, 1);
        assert.ok(
            fake.requests[2].at - fake.requests[0].at >= 250,
            `الفارق الزمني ${fake.requests[2].at - fake.requests[0].at}ms`
        );
        assert.ok(result.transcript.length > 0);
    } finally {
        await fake.close();
        await removeTempRoot(root);
    }
});

test('WebM وM4A يُحوّلان تلقائياً إلى MP3 قبل الإرسال', async t => {
    const root = await makeTempRoot();

    try {
        const webmPath = path.join(root, 'recording.webm');
        const m4aPath = path.join(root, 'recording.m4a');

        try {
            await generateAudio(webmPath, { seconds: 3, format: 'webm' });
            await generateAudio(m4aPath, { seconds: 3, format: 'm4a' });
        } catch (error) {
            t.skip(`تعذر توليد ملفات الاختبار: ${error.message}`);
            return;
        }

        const cases = [
            { filePath: webmPath, fileName: 'recording.webm', mimeType: 'audio/webm', text: 'نص WebM' },
            { filePath: m4aPath, fileName: 'recording.m4a', mimeType: 'audio/mp4', text: 'نص M4A' }
        ];

        for (const item of cases) {
            const buffer = await fsp.readFile(item.filePath);
            const fake = await startFakeCohere(() => ({ text: item.text }));

            try {
                const result = await transcribeAudio({
                    ...baseOptions({ cohereEndpoint: fake.url }),
                    fileBuffer: buffer,
                    fileName: item.fileName,
                    mimeType: item.mimeType,
                    directEligible: false,
                    tempRoot: root
                });

                assert.equal(result.mode, 'ffmpeg');
                assert.equal(result.chunks, 1);
                assert.equal(result.split, false);
                assert.equal(result.transcript, item.text);
                assert.equal(fake.requests.length, 1);
            } finally {
                await fake.close();
            }
        }
    } finally {
        await removeTempRoot(root);
    }
});

test('المقطع الذي يتعذر تقسيمه يعطي خطأ واضحاً دون إرساله إلى Cohere', async () => {
    const root = await makeTempRoot();
    const inputPath = path.join(root, 'lecture.wav');
    await generateAudio(inputPath, { seconds: 12, format: 'wav' });

    const buffer = await fsp.readFile(inputPath);
    const fake = await startFakeCohere(() => ({ text: 'يجب ألا يصل هذا الطلب' }));

    try {
        await assert.rejects(
            () => transcribeAudio({
                ...baseOptions({ cohereEndpoint: fake.url }),
                fileBuffer: buffer,
                fileName: 'lecture.wav',
                mimeType: 'audio/wav',
                directEligible: false,
                maxChunkSeconds: 5,
                overlapSeconds: 1,
                maxChunkBytes: 1000,
                tempRoot: root
            }),
            error => {
                assert.ok(error instanceof TranscriptionError);
                assert.equal(error.statusCode, 502);
                assert.equal(error.code, 'CHUNK_SIZE_UNSPLITTABLE');
                assert.equal(error.chunkIndex, 1);
                assert.match(error.message, /تعذر تقسيم المقطع/);
                return true;
            }
        );

        assert.equal(fake.requests.length, 0);
        assert.deepEqual(await listDirectory(root), ['lecture.wav']);
    } finally {
        await fake.close();
        await removeTempRoot(root);
    }
});

test('حساب الخطوة الأولية يحترم 20MiB و25 دقيقة والتداخل', () => {
    const seconds = computeInitialChunkSeconds({
        maxChunkBytes: DEFAULT_MAX_CHUNK_BYTES,
        bitrateKbps: DEFAULT_BITRATE_KBPS,
        overlapSeconds: DEFAULT_OVERLAP_SECONDS,
        maxChunkSeconds: DEFAULT_MAX_CHUNK_SECONDS,
        utilization: DEFAULT_CHUNK_SIZE_UTILIZATION
    });

    const bytesPerSecond = (DEFAULT_BITRATE_KBPS * 1000) / 8;
    const estimatedBytes = (seconds + DEFAULT_OVERLAP_SECONDS) * bytesPerSecond;

    assert.ok(seconds >= MIN_CHUNK_SECONDS);
    assert.ok(seconds <= DEFAULT_MAX_CHUNK_SECONDS - DEFAULT_OVERLAP_SECONDS);
    assert.ok(estimatedBytes <= DEFAULT_MAX_CHUNK_BYTES);
});

test('تقليل الخطوة بعد تجاوز الحجم يعطي حجماً أصغر', () => {
    const next = computeReducedChunkSeconds(100, 30 * 1024 * 1024, 20 * 1024 * 1024);

    assert.ok(next < 100);
    assert.ok(next >= MIN_CHUNK_SECONDS);
});

test('المقطع الأكبر من الحد يُعاد تقسيمه تلقائياً قبل الإرسال', async () => {
    const root = await makeTempRoot();
    const inputPath = path.join(root, 'lecture.wav');
    await generateAudio(inputPath, { seconds: 12, format: 'wav' });

    const buffer = await fsp.readFile(inputPath);
    const originalCopy = Buffer.from(buffer);
    const responses = ['ألف باء جيم دال هاء', 'جيم دال هاء واو زاي'];
    const fake = await startFakeCohere(({ index }) => ({ text: responses[index] || '' }));
    const chunkEvents = [];
    const resplitEvents = [];

    try {
        const result = await transcribeAudio({
            ...baseOptions({ cohereEndpoint: fake.url }),
            fileBuffer: buffer,
            fileName: 'lecture.wav',
            mimeType: 'audio/wav',
            directEligible: false,
            maxChunkBytes: 100 * 1024,
            maxChunkSeconds: 60,
            overlapSeconds: 1,
            chunkSizeUtilization: 1.2,
            tempRoot: root,
            onProgress: event => {
                if (event.type === 'chunk') {
                    chunkEvents.push(event);
                } else if (event.type === 'chunk-resplit') {
                    resplitEvents.push(event);
                }
            }
        });

        assert.ok(resplitEvents.length >= 1, 'لم يحدث أي إعادة تقسيم');
        assert.equal(result.chunks, 2);
        assert.equal(result.transcript, 'ألف باء جيم دال هاء\n\nواو زاي');
        assert.equal(fake.requests.length, 2);
        assert.equal(fake.maxInFlight, 1);

        for (const event of chunkEvents) {
            assert.ok(
                event.bytes <= 100 * 1024,
                `المقطع ${event.index} حجمه ${event.bytes} بايت`
            );
        }

        assert.deepEqual(buffer, originalCopy);
        assert.deepEqual(await listDirectory(root), ['lecture.wav']);
    } finally {
        await fake.close();
        await removeTempRoot(root);
    }
});

test('حد مدة المقطع يُطبق كقيد إضافي حتى مع حجم صغير', async () => {
    const root = await makeTempRoot();
    const inputPath = path.join(root, 'lecture.wav');
    await generateAudio(inputPath, { seconds: 12, format: 'wav' });

    const buffer = await fsp.readFile(inputPath);
    const fake = await startFakeCohere(({ index }) => ({ text: `نص ${index + 1}` }));
    const chunkEvents = [];

    try {
        const result = await transcribeAudio({
            ...baseOptions({ cohereEndpoint: fake.url }),
            fileBuffer: buffer,
            fileName: 'lecture.wav',
            mimeType: 'audio/wav',
            directEligible: false,
            maxChunkBytes: 20 * 1024 * 1024,
            maxChunkSeconds: 3,
            overlapSeconds: 1,
            tempRoot: root,
            onProgress: event => {
                if (event.type === 'chunk') {
                    chunkEvents.push(event);
                }
            }
        });

        assert.equal(result.chunks, 6);
        assert.equal(chunkEvents.length, 6);
        assert.equal(fake.requests.length, 6);

        for (const event of chunkEvents) {
            assert.ok(
                event.end - event.start <= 3,
                `مدة المقطع ${event.index} هي ${event.end - event.start}`
            );
        }
    } finally {
        await fake.close();
        await removeTempRoot(root);
    }
});

test('مقطع فعلي أكبر من 20MiB يُعاد تقسيمه تلقائياً قبل الإرسال', async () => {
    const root = await makeTempRoot();
    const inputPath = path.join(root, 'lecture-30min.wav');
    await generateAudio(inputPath, {
        seconds: 1800,
        format: 'wav',
        sampleRate: 8000,
        channels: 1
    });

    const buffer = await fsp.readFile(inputPath);
    const beforeHash = crypto.createHash('sha256').update(buffer).digest('hex');
    const maxChunkBytes = 20 * 1024 * 1024;
    const fake = await startFakeCohere(({ index }) => ({ text: `نص المقطع رقم ${index + 1}` }));
    const chunkEvents = [];
    const resplitEvents = [];

    try {
        const result = await transcribeAudio({
            ...baseOptions({ cohereEndpoint: fake.url }),
            fileBuffer: buffer,
            fileName: 'lecture-30min.wav',
            mimeType: 'audio/wav',
            directEligible: false,
            maxChunkBytes,
            maxChunkSeconds: 40 * 60,
            overlapSeconds: DEFAULT_OVERLAP_SECONDS,
            chunkSizeUtilization: 1.2,
            tempRoot: root,
            onProgress: event => {
                if (event.type === 'chunk') {
                    chunkEvents.push(event);
                } else if (event.type === 'chunk-resplit') {
                    resplitEvents.push(event);
                }
            }
        });

        const afterHash = crypto.createHash('sha256').update(buffer).digest('hex');

        assert.ok(resplitEvents.length >= 1, 'لم يحدث أي إعادة تقسيم');
        assert.ok(
            resplitEvents.some(event => event.bytes > maxChunkBytes),
            'لم يُنتج أي مقطع فعلي أكبر من 20MiB'
        );
        assert.equal(result.chunks, chunkEvents.length);
        assert.equal(fake.requests.length, result.chunks);
        assert.equal(fake.maxInFlight, 1);

        for (const event of chunkEvents) {
            assert.ok(
                event.bytes <= maxChunkBytes,
                `المقطع ${event.index} حجمه ${event.bytes} بايت`
            );
        }

        assert.equal(afterHash, beforeHash);
        assert.deepEqual(await listDirectory(root), ['lecture-30min.wav']);

        console.log(
            'أحجام مقاطع اختبار إعادة التقسيم الفعلي (>20MiB):',
            resplitEvents.map(event => event.bytes),
            '=>',
            chunkEvents.map(event => event.bytes)
        );
    } finally {
        await fake.close();
        await removeTempRoot(root);
    }
});

test('المعالجة تحترم 5 طلبات لكل 60 ثانية باستخدام ساعة وهمية', async () => {
    const root = await makeTempRoot();
    const inputPath = path.join(root, 'lecture.wav');
    await generateAudio(inputPath, { seconds: 12, format: 'wav' });

    const buffer = await fsp.readFile(inputPath);
    const fake = await startFakeCohere(() => ({ text: 'نص مقطع' }));
    let now = 0;
    const sleeps = [];
    const limiter = new SlidingWindowRateLimiter({
        maxRequests: 5,
        windowMs: 60000,
        now: () => now,
        sleep: async ms => {
            sleeps.push(ms);
            now += ms;
        }
    });

    try {
        const result = await transcribeAudio({
            ...baseOptions({ cohereEndpoint: fake.url, limiter }),
            fileBuffer: buffer,
            fileName: 'lecture.wav',
            mimeType: 'audio/wav',
            directEligible: false,
            maxChunkBytes: 20 * 1024 * 1024,
            maxChunkSeconds: 3,
            overlapSeconds: 1,
            tempRoot: root
        });

        assert.equal(result.chunks, 6);
        assert.equal(fake.requests.length, 6);
        assert.equal(sleeps.length, 1);
        assert.ok(sleeps[0] >= 60000, `مدة الانتظار ${sleeps[0]}ms`);
    } finally {
        await fake.close();
        await removeTempRoot(root);
    }
});

test('تسجيل 50 دقيقة وحجم أصلي 114MB يُقسّم دون تجاوز 20MiB', async () => {
    const root = await makeTempRoot();
    const inputPath = path.join(root, 'lecture-50min.wav');
    await generateAudio(inputPath, {
        seconds: 3000,
        format: 'wav',
        sampleRate: 20000,
        channels: 1
    });

    const buffer = await fsp.readFile(inputPath);
    const beforeHash = crypto.createHash('sha256').update(buffer).digest('hex');

    assert.ok(buffer.length >= 100 * 1024 * 1024, `حجم الأصل ${buffer.length} بايت`);
    assert.ok(buffer.length <= 130 * 1024 * 1024, `حجم الأصل ${buffer.length} بايت`);

    const fake = await startFakeCohere(({ index }) => ({ text: `نص المقطع رقم ${index + 1}` }));
    const chunkEvents = [];

    try {
        const result = await transcribeAudio({
            ...baseOptions({ cohereEndpoint: fake.url }),
            fileBuffer: buffer,
            fileName: 'lecture-50min.wav',
            mimeType: 'audio/wav',
            directEligible: false,
            tempRoot: root,
            onProgress: event => {
                if (event.type === 'chunk') {
                    chunkEvents.push(event);
                }
            }
        });

        const afterHash = crypto.createHash('sha256').update(buffer).digest('hex');

        assert.equal(result.mode, 'ffmpeg');
        assert.equal(result.split, true);
        assert.ok(result.chunks >= 2, `عدد المقاطع ${result.chunks}`);
        assert.equal(result.chunks, chunkEvents.length);
        assert.equal(fake.requests.length, result.chunks);
        assert.equal(fake.maxInFlight, 1);

        for (const event of chunkEvents) {
            assert.ok(
                event.bytes <= 20 * 1024 * 1024,
                `المقطع ${event.index} حجمه ${event.bytes} بايت`
            );
            assert.ok(
                event.end - event.start <= 25 * 60,
                `مدة المقطع ${event.index} هي ${event.end - event.start}`
            );
        }

        assert.match(result.transcript, /نص المقطع رقم 1/);
        assert.ok(
            result.transcript.indexOf('نص المقطع رقم 1')
            < result.transcript.indexOf('نص المقطع رقم 2')
        );
        assert.equal(afterHash, beforeHash);
        assert.deepEqual(await listDirectory(root), ['lecture-50min.wav']);

        console.log(
            'أحجام مقاطع اختبار 50 دقيقة/114MB:',
            chunkEvents.map(event => event.bytes)
        );
    } finally {
        await fake.close();
        await removeTempRoot(root);
    }
});

test('غياب FFmpeg يعطي خطأ 503 واضحاً مع تنظيف المؤقت', async () => {
    const root = await makeTempRoot();
    const inputPath = path.join(root, 'lecture.wav');
    await generateAudio(inputPath, { seconds: 3, format: 'wav' });

    const buffer = await fsp.readFile(inputPath);

    try {
        await assert.rejects(
            () => transcribeAudio({
                ...baseOptions({ cohereEndpoint: 'http://127.0.0.1:1/v2/audio/transcriptions' }),
                fileBuffer: buffer,
                fileName: 'lecture.wav',
                mimeType: 'audio/wav',
                directEligible: false,
                ffmpegPath: path.join(root, 'missing-ffmpeg.exe'),
                tempRoot: root
            }),
            error => {
                assert.ok(error instanceof TranscriptionError);
                assert.equal(error.statusCode, 503);
                assert.match(error.message, /FFmpeg/);
                return true;
            }
        );

        assert.deepEqual(await listDirectory(root), ['lecture.wav']);
    } finally {
        await removeTempRoot(root);
    }
});

test('الملف التالف يعطي خطأ واضحاً مع تنظيف المؤقت', async () => {
    const root = await makeTempRoot();

    try {
        await assert.rejects(
            () => transcribeAudio({
                ...baseOptions({ cohereEndpoint: 'http://127.0.0.1:1/v2/audio/transcriptions' }),
                fileBuffer: Buffer.from('this is not an audio file'),
                fileName: 'broken.mp3',
                mimeType: 'audio/mpeg',
                directEligible: false,
                tempRoot: root
            }),
            error => {
                assert.ok(error instanceof TranscriptionError);
                assert.ok([415, 502].includes(error.statusCode), `status=${error.statusCode}`);
                return true;
            }
        );

        assert.deepEqual(await listDirectory(root), []);
    } finally {
        await removeTempRoot(root);
    }
});
