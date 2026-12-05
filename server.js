const express = require('express');
const cors = require('cors');
const { Pool } = require('pg');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const multer = require('multer');
const { transcribeAudio, TranscriptionError } = require('./audio-transcription');
const {
    DocumentExportError,
    buildTranscriptDocx,
    buildTranscriptPdf,
    shutdownDocumentExport
} = require('./document-export');
const {
    GeminiStudyError,
    summarizeLectureTranscript,
    generateLectureQuiz
} = require('./gemini-study-tools');
require('dotenv').config();

const app = express();

app.use(cors({
    origin: '*'
}));

app.use(express.json());
app.use((req, res, next) => {
    console.log('Request:', req.method, req.url);
    next();
});
const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: {
        rejectUnauthorized: false
    }
});
pool.query('SELECT current_database(), current_user, inet_server_addr()')
    .then(result => {
        console.log('معلومات قاعدة البيانات:', result.rows[0]);
        return pool.query(`
            CREATE TABLE IF NOT EXISTS lecture_quizzes (
                id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                lecture_id UUID NOT NULL REFERENCES lectures(id) ON DELETE CASCADE,
                user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                title TEXT NOT NULL,
                questions_json JSONB NOT NULL,
                answers_json JSONB,
                score INTEGER,
                total_questions INTEGER NOT NULL,
                submitted_at TIMESTAMPTZ,
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            );
            CREATE INDEX IF NOT EXISTS idx_lecture_quizzes_lecture_user_created
                ON lecture_quizzes (lecture_id, user_id, created_at DESC);
        `);
    })
    .catch(error => {
        console.error('خطأ الاتصال بقاعدة البيانات:', error.message);
    });
// إعداد استقبال الملفات الصوتية
const storage = multer.memoryStorage();

const upload = multer({
    storage: storage,
    limits: {
        fileSize: 200 * 1024 * 1024
    },
    fileFilter: (req, file, cb) => {
        if (file.mimetype.startsWith('audio/')) {
            cb(null, true);
        } else {
            cb(new Error('يُسمح برفع الملفات الصوتية فقط'));
        }
    }
});

// إعدادات صيغ Cohere Transcribe Arabic
const COHERE_SUPPORTED_EXTENSIONS = new Set(['flac', 'mp3', 'mpeg', 'mpga', 'ogg', 'wav']);
const COHERE_SUPPORTED_MIME_TYPES = new Set([
    'audio/flac',
    'audio/x-flac',
    'audio/mpeg',
    'audio/mp3',
    'audio/mpeg3',
    'audio/x-mpeg-3',
    'audio/ogg',
    'audio/oga',
    'audio/opus',
    'audio/wav',
    'audio/wave',
    'audio/x-wav'
]);

function getAudioExtension(fileName) {
    const name = String(fileName || '').trim();
    const dotIndex = name.lastIndexOf('.');

    if (dotIndex === -1 || dotIndex === name.length - 1) {
        return '';
    }

    return name.slice(dotIndex + 1).toLowerCase();
}

function isCohereSupportedAudio(fileName, mimeType) {
    const extension = getAudioExtension(fileName);

    if (extension && COHERE_SUPPORTED_EXTENSIONS.has(extension)) {
        return true;
    }

    const normalizedMime = String(mimeType || '').split(';')[0].trim().toLowerCase();
    return COHERE_SUPPORTED_MIME_TYPES.has(normalizedMime);
}

function getCohereUploadFileName(fileName, mimeType) {
    const extension = getAudioExtension(fileName);

    if (COHERE_SUPPORTED_EXTENSIONS.has(extension)) {
        return `lecture-audio.${extension === 'mpeg' ? 'mp3' : extension}`;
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
        'audio/x-wav': 'wav'
    };

    return `lecture-audio.${extensionByMime[normalizedMime] || 'mp3'}`;
}

function getBearerToken(req) {
    const authHeader = req.headers.authorization || '';

    if (!authHeader.startsWith('Bearer ')) {
        return null;
    }

    return authHeader.slice(7).trim() || null;
}

// التحقق من جلسة الدخول وإرجاع معرّف المستخدم، مع إرسال رد واضح عند الفشل
function getAuthenticatedUserId(req, res) {
    const token = getBearerToken(req);

    if (!token) {
        res.status(401).json({
            success: false,
            message: 'يجب تسجيل الدخول أولاً'
        });
        return null;
    }

    let decoded;

    try {
        decoded = jwt.verify(token, process.env.JWT_SECRET);
    } catch (jwtError) {
        res.status(401).json({
            success: false,
            message: 'جلسة الدخول غير صالحة أو منتهية، يرجى إعادة تسجيل الدخول'
        });
        return null;
    }

    const userId = decoded && decoded.id;

    if (!userId) {
        res.status(401).json({
            success: false,
            message: 'بيانات المستخدم في الجلسة غير صالحة'
        });
        return null;
    }

    return userId;
}

// توحيد الاسم: إزالة المسافات الزائدة ورفض القيم الفارغة
function normalizeEntityName(value) {
    if (typeof value !== 'string') {
        return null;
    }

    const name = value.trim();
    return name || null;
}

// رفع الملف الصوتي وحفظه داخل Neon
app.post('/lectures/:id/audio', upload.single('audio'), async (req, res) => {
   console.log('وصل طلب رفع الصوت إلى الخادم');
   
    try {
        const lectureId = req.params.id;

        if (!req.file) {
            return res.status(400).json({
                success: false,
                message: 'لم يتم اختيار ملف صوتي'
            });
        }

        // التأكد من وجود المحاضرة
        const lecture = await pool.query(
            'SELECT id FROM lectures WHERE id = $1',
            [lectureId]
        );

        if (lecture.rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: 'المحاضرة غير موجودة'
            });
        }

        // حفظ الملف الصوتي في قاعدة البيانات
        const originalName = req.file.originalname;

const decodedFileName = /[ÃÂØÙ]/.test(originalName)
    ? Buffer.from(originalName, 'latin1').toString('utf8')
    : originalName;
        const result = await pool.query(
            `INSERT INTO lecture_files
            (lecture_id, file_type, file_name, file_size_bytes, mime_type, is_original, file_data)
            VALUES ($1, $2, $3, $4, $5, $6, $7)
            RETURNING id AS file_id`,
            [
                lectureId,
                'audio',
                decodedFileName,
                req.file.size,
                req.file.mimetype,
                true,
                req.file.buffer
            ]
        );

        res.status(201).json({
            success: true,
            message: 'تم حفظ التسجيل الصوتي بنجاح',
            file: {
                id: result.rows[0].file_id,
                name: decodedFileName,
                size: req.file.size
            }
        });

    } catch (error) {
        console.error(error);

        res.status(500).json({
            success: false,
            message: 'تعذر حفظ الملف الصوتي'
        });
    }
});
console.log('تم تسجيل مسار رفع الصوت بنجاح');
app.post('/signup', async (req, res) => {
    console.log('وصل طلب التسجيل إلى الخادم');
    try {
        const { name, email, password, university, major, level, year } = req.body || {};

        if (!name || !String(name).trim() || !email || !String(email).trim() || !password) {
            return res.status(400).json({
                success: false,
                message: 'الاسم والبريد الإلكتروني وكلمة المرور مطلوبة'
            });
        }

        if (typeof password !== 'string' || password.length < 8) {
            return res.status(400).json({
                success: false,
                message: 'كلمة المرور يجب أن تتكون من 8 أحرف على الأقل'
            });
        }

        const normalizedEmail = String(email).trim().toLowerCase();
        const passwordHash = await bcrypt.hash(password, 12);

        const result = await pool.query(
            `INSERT INTO users
            (name, email, password_hash, university, major, level, year)
            VALUES ($1, $2, $3, $4, $5, $6, $7)
            RETURNING id, name, email, university, major, level, year`,
            [
                String(name).trim(),
                normalizedEmail,
                passwordHash,
                university || null,
                major || null,
                level || null,
                year || null
            ]
        );

        res.status(201).json({
            success: true,
            message: 'تم إنشاء الحساب بنجاح',
            user: result.rows[0]
        });

    } catch (error) {
        console.error(error);

        if (error.code === '23505') {
            return res.status(409).json({
                success: false,
                message: 'البريد الإلكتروني مسجل مسبقًا'
            });
        }

        res.status(500).json({
            success: false,
            message: 'حدث خطأ أثناء إنشاء الحساب'
        });
    }
});
app.post('/login', async (req, res) => {
    try {
        const { email, password } = req.body;

        if (!email || !password) {
            return res.status(400).json({
                success: false,
                message: 'البريد الإلكتروني وكلمة المرور مطلوبان'
            });
        }

        const result = await pool.query(
            'SELECT * FROM users WHERE email = $1',
            [email.toLowerCase()]
        );

        if (result.rows.length === 0) {
            return res.status(401).json({
                success: false,
                message: 'البريد الإلكتروني أو كلمة المرور غير صحيحة'
            });
        }

        const user = result.rows[0];

        const validPassword = await bcrypt.compare(
            password,
            user.password_hash
        );

        if (!validPassword) {
            return res.status(401).json({
                success: false,
                message: 'البريد الإلكتروني أو كلمة المرور غير صحيحة'
            });
        }

        const token = jwt.sign(
            { id: user.id },
            process.env.JWT_SECRET,
            { expiresIn: '7d' }
        );

        res.json({
            success: true,
            message: 'تم تسجيل الدخول بنجاح',
            token,
            user: {
                id: user.id,
                name: user.name,
                email: user.email,
                university: user.university,
                major: user.major,
                level: user.level,
                year: user.year
            }
        });

    } catch (error) {
        console.error(error);
        res.status(500).json({
            success: false,
            message: 'حدث خطأ أثناء تسجيل الدخول'
        });
    }
});
app.post('/subjects', async (req, res) => {
    try {
        const { user_id, name } = req.body || {};

        if (!user_id || !name || !String(name).trim()) {
            return res.status(400).json({
                success: false,
                message: 'بيانات المستخدم واسم المادة مطلوبان'
            });
        }

        const userCheck = await pool.query(
            'SELECT id FROM users WHERE id = $1',
            [user_id]
        );

        if (userCheck.rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: 'المستخدم غير موجود'
            });
        }

        const result = await pool.query(
            `INSERT INTO subjects (user_id, name)
             VALUES ($1, $2)
             RETURNING id, user_id, name, created_at`,
            [user_id, String(name).trim()]
        );

        res.status(201).json({
            success: true,
            subject: result.rows[0]
        });

    } catch (error) {
        console.error(error);

        if (error.code === '22P02') {
            return res.status(400).json({
                success: false,
                message: 'معرّف المستخدم غير صالح'
            });
        }

        res.status(500).json({
            success: false,
            message: 'تعذر حفظ المادة'
        });
    }
});
app.get('/', (req, res) => {
    res.send('Mohadarati Backend is running!');
});
app.get('/subjects/:user_id', async (req, res) => {
    try {
        const { user_id } = req.params;

        const result = await pool.query(
            `SELECT s.id, s.user_id, s.name, s.created_at,
                    COUNT(l.id)::int AS lecture_count
             FROM subjects s
             LEFT JOIN lectures l ON l.subject_id = s.id
             WHERE s.user_id = $1
             GROUP BY s.id
             ORDER BY s.created_at DESC`,
            [user_id]
        );

        res.json({
            success: true,
            subjects: result.rows
        });

    } catch (error) {
        console.error(error);

        if (error.code === '22P02') {
            return res.status(400).json({
                success: false,
                message: 'معرّف المستخدم غير صالح'
            });
        }

        res.status(500).json({
            success: false,
            message: 'تعذر تحميل المواد'
        });
    }
});
// إنشاء محاضرة جديدة وحفظها في قاعدة البيانات
app.post('/lectures', async (req, res) => {
    try {
        const { subject_id, name } = req.body || {};

        if (!subject_id || !name || !String(name).trim()) {
            return res.status(400).json({
                success: false,
                message: 'معرّف المقياس واسم المحاضرة مطلوبان'
            });
        }

        const subjectCheck = await pool.query(
            'SELECT id FROM subjects WHERE id = $1',
            [subject_id]
        );

        if (subjectCheck.rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: 'المقياس غير موجود'
            });
        }

        const result = await pool.query(
            `INSERT INTO lectures (subject_id, name)
             VALUES ($1, $2)
             RETURNING id, subject_id, name, created_at`,
            [subject_id, String(name).trim()]
        );

        res.status(201).json({
            success: true,
            message: 'تم إنشاء المحاضرة بنجاح',
            lecture: result.rows[0]
        });

    } catch (error) {
        console.error(error);

        if (error.code === '22P02') {
            return res.status(400).json({
                success: false,
                message: 'معرّف المقياس غير صالح'
            });
        }

        res.status(500).json({
            success: false,
            message: 'تعذر حفظ المحاضرة'
        });
    }
});

// تعديل اسم مقياس مع التحقق من JWT وملكية المستخدم
app.patch('/subjects/:id', async (req, res) => {
    try {
        const userId = getAuthenticatedUserId(req, res);
        if (!userId) return;

        const name = normalizeEntityName(req.body && req.body.name);

        if (!name) {
            return res.status(400).json({
                success: false,
                message: 'يرجى إدخال اسم غير فارغ للمقياس'
            });
        }

        if (name.length > 200) {
            return res.status(400).json({
                success: false,
                message: 'اسم المقياس طويل جداً، الحد الأقصى 200 حرف'
            });
        }

        const result = await pool.query(
            `UPDATE subjects
             SET name = $1, updated_at = NOW()
             WHERE id = $2 AND user_id = $3
             RETURNING id, user_id, name, updated_at`,
            [name, req.params.id, userId]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: 'المقياس غير موجود أو لا تملك صلاحية تعديله'
            });
        }

        res.json({
            success: true,
            message: 'تم تحديث اسم المقياس بنجاح',
            subject: result.rows[0]
        });

    } catch (error) {
        console.error(error);

        if (error.code === '22P02') {
            return res.status(400).json({
                success: false,
                message: 'معرّف المقياس غير صالح'
            });
        }

        res.status(500).json({
            success: false,
            message: 'تعذر تحديث اسم المقياس'
        });
    }
});

// تعديل اسم محاضرة مع التحقق من JWT وملكية المقياس التابعة له
app.patch('/lectures/:id', async (req, res) => {
    try {
        const userId = getAuthenticatedUserId(req, res);
        if (!userId) return;

        const name = normalizeEntityName(req.body && req.body.name);

        if (!name) {
            return res.status(400).json({
                success: false,
                message: 'يرجى إدخال اسم غير فارغ للمحاضرة'
            });
        }

        if (name.length > 200) {
            return res.status(400).json({
                success: false,
                message: 'اسم المحاضرة طويل جداً، الحد الأقصى 200 حرف'
            });
        }

        const result = await pool.query(
            `UPDATE lectures l
             SET name = $1, updated_at = NOW()
             FROM subjects s
             WHERE l.id = $2
               AND l.subject_id = s.id
               AND s.user_id = $3
             RETURNING l.id, l.subject_id, l.name, l.updated_at`,
            [name, req.params.id, userId]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: 'المحاضرة غير موجودة أو لا تملك صلاحية تعديلها'
            });
        }

        res.json({
            success: true,
            message: 'تم تحديث اسم المحاضرة بنجاح',
            lecture: result.rows[0]
        });

    } catch (error) {
        console.error(error);

        if (error.code === '22P02') {
            return res.status(400).json({
                success: false,
                message: 'معرّف المحاضرة غير صالح'
            });
        }

        res.status(500).json({
            success: false,
            message: 'تعذر تحديث اسم المحاضرة'
        });
    }
});


// تحميل محاضرات مقياس معين
app.get('/lectures/:subject_id', async (req, res) => {
    try {
        const { subject_id } = req.params;

        const result = await pool.query(
            `SELECT l.*,
                    EXISTS (
                        SELECT 1
                        FROM lecture_files lf
                        WHERE lf.lecture_id = l.id
                          AND lf.file_type = 'audio'
                          AND lf.file_data IS NOT NULL
                    ) AS has_audio
             FROM lectures l
             WHERE l.subject_id = $1
             ORDER BY l.created_at DESC`,
            [subject_id]
        );

        res.json({
            success: true,
            lectures: result.rows
        });

    } catch (error) {
        console.error(error);

        if (error.code === '22P02') {
            return res.status(400).json({
                success: false,
                message: 'معرّف المقياس غير صالح'
            });
        }

        res.status(500).json({
            success: false,
            message: 'تعذر تحميل المحاضرات'
        });
    }
});

// استرجاع الملف الصوتي المحفوظ لمحاضرة معينة مع دعم طلبات Range
app.get('/lectures/:id/audio', async (req, res) => {
    try {
        const { id } = req.params;

        const result = await pool.query(
            `SELECT file_name, mime_type, file_data
             FROM lecture_files
             WHERE lecture_id = $1
               AND file_type = 'audio'
               AND file_data IS NOT NULL
             ORDER BY created_at DESC
             LIMIT 1`,
            [id]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: 'لا يوجد تسجيل صوتي محفوظ لهذه المحاضرة'
            });
        }

        const file = result.rows[0];
        const fileBuffer = file.file_data;
        const totalSize = fileBuffer.length;

        if (!totalSize) {
            return res.status(404).json({
                success: false,
                message: 'الملف الصوتي فارغ أو غير متوفر'
            });
        }

        const mimeType = file.mime_type || 'audio/mpeg';
        const safeName = encodeURIComponent(file.file_name || 'lecture-audio');

        res.setHeader('Content-Type', mimeType);
        res.setHeader('Accept-Ranges', 'bytes');
        res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${safeName}`);

        const range = req.headers.range;

        if (!range) {
            res.setHeader('Content-Length', totalSize);
            return res.status(200).send(fileBuffer);
        }

        const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());

        if (!match || (!match[1] && !match[2])) {
            res.setHeader('Content-Range', `bytes */${totalSize}`);
            return res.status(416).end();
        }

        let start;
        let end;

        if (match[1] === '') {
            const suffixLength = parseInt(match[2], 10);
            if (!Number.isFinite(suffixLength) || suffixLength <= 0) {
                res.setHeader('Content-Range', `bytes */${totalSize}`);
                return res.status(416).end();
            }
            start = Math.max(0, totalSize - suffixLength);
            end = totalSize - 1;
        } else {
            start = parseInt(match[1], 10);
            end = match[2] ? parseInt(match[2], 10) : totalSize - 1;
        }

        end = Math.min(end, totalSize - 1);

        if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= totalSize || start > end) {
            res.setHeader('Content-Range', `bytes */${totalSize}`);
            return res.status(416).end();
        }

        const chunk = fileBuffer.subarray(start, end + 1);
        res.setHeader('Content-Range', `bytes ${start}-${end}/${totalSize}`);
        res.setHeader('Content-Length', chunk.length);
        return res.status(206).send(chunk);

    } catch (error) {
        console.error(error);

        if (error.code === '22P02') {
            return res.status(400).json({
                success: false,
                message: 'معرّف المحاضرة غير صالح'
            });
        }

        res.status(500).json({
            success: false,
            message: 'تعذر استرجاع الملف الصوتي'
        });
    }
});

// حراسة التزامن لعمليات التفريغ الصوتي
const MAX_TRANSCRIBE_AUDIO_BYTES = 200 * 1024 * 1024;
const MAX_CONCURRENT_TRANSCRIPTIONS = Math.max(
    1,
    Number(process.env.MAX_CONCURRENT_TRANSCRIPTIONS) || 1
);
const activeTranscriptionLectures = new Set();
let activeTranscriptionJobs = 0;

function acquireTranscriptionSlot(lectureId) {
    if (activeTranscriptionLectures.has(lectureId)) {
        return {
            ok: false,
            status: 409,
            message: 'يوجد تفريغ قيد التنفيذ لهذه المحاضرة بالفعل، يرجى الانتظار حتى ينتهي.'
        };
    }

    if (activeTranscriptionJobs >= MAX_CONCURRENT_TRANSCRIPTIONS) {
        return {
            ok: false,
            status: 429,
            message: 'الخادم مشغول بعملية تفريغ أخرى، يرجى المحاولة بعد قليل.',
            retryAfter: 30
        };
    }

    activeTranscriptionLectures.add(lectureId);
    activeTranscriptionJobs += 1;

    let released = false;

    return {
        ok: true,
        release() {
            if (released) {
                return;
            }
            released = true;
            activeTranscriptionLectures.delete(lectureId);
            activeTranscriptionJobs = Math.max(0, activeTranscriptionJobs - 1);
        }
    };
}

// تفريغ التسجيل الصوتي عبر Cohere Transcribe Arabic
app.post('/lectures/:id/transcribe', async (req, res) => {
    let releaseTranscriptionSlot = null;

    try {
        const token = getBearerToken(req);

        if (!token) {
            return res.status(401).json({
                success: false,
                message: 'يجب تسجيل الدخول أولاً'
            });
        }

        let decoded;
        try {
            decoded = jwt.verify(token, process.env.JWT_SECRET);
        } catch (jwtError) {
            return res.status(401).json({
                success: false,
                message: 'جلسة الدخول غير صالحة أو منتهية، يرجى إعادة تسجيل الدخول'
            });
        }

        const userId = decoded && decoded.id;
        if (!userId) {
            return res.status(401).json({
                success: false,
                message: 'بيانات المستخدم في الجلسة غير صالحة'
            });
        }

        const lectureId = req.params.id;

        // جلب بيانات الملف الوصفية أولاً دون تحميل محتواه
        const audioResult = await pool.query(
            `SELECT lf.id AS file_id,
                    lf.file_name,
                    lf.mime_type,
                    lf.file_size_bytes
             FROM lectures l
             JOIN subjects s ON s.id = l.subject_id
             JOIN lecture_files lf ON lf.lecture_id = l.id
             WHERE l.id = $1
               AND s.user_id = $2
               AND lf.file_type = 'audio'
               AND lf.file_data IS NOT NULL
             ORDER BY lf.created_at DESC
             LIMIT 1`,
            [lectureId, userId]
        );

        if (audioResult.rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: 'المحاضرة غير موجودة أو لا تملك صلاحية الوصول إليها، أو لا يوجد تسجيل صوتي محفوظ لها'
            });
        }

        const audio = audioResult.rows[0];

        if (!process.env.COHERE_API_KEY) {
            return res.status(500).json({
                success: false,
                message: 'خدمة التفريغ الصوتي غير مهيأة على الخادم.'
            });
        }

        const declaredSize = Number(audio.file_size_bytes) || 0;

        if (declaredSize > MAX_TRANSCRIBE_AUDIO_BYTES) {
            return res.status(413).json({
                success: false,
                message: 'حجم التسجيل يتجاوز الحد الأقصى المدعوم للتفريغ (200 ميجابايت).'
            });
        }

        const transcriptionSlot = acquireTranscriptionSlot(lectureId);

        if (!transcriptionSlot.ok) {
            if (transcriptionSlot.retryAfter) {
                res.setHeader('Retry-After', String(transcriptionSlot.retryAfter));
            }

            return res.status(transcriptionSlot.status).json({
                success: false,
                message: transcriptionSlot.message,
                ...(transcriptionSlot.retryAfter
                    ? { retry_after: transcriptionSlot.retryAfter }
                    : {})
            });
        }

        releaseTranscriptionSlot = transcriptionSlot.release;

        // تحميل محتوى الملف بعد التحقق من الملكية والتزامن
        const fileResult = await pool.query(
            'SELECT file_data FROM lecture_files WHERE id = $1',
            [audio.file_id]
        );

        let fileBuffer = fileResult.rows[0] && fileResult.rows[0].file_data;

        if (!fileBuffer || !fileBuffer.length) {
            return res.status(404).json({
                success: false,
                message: 'ملف التسجيل الصوتي غير متوفر أو فارغ.'
            });
        }

        if (fileBuffer.length > MAX_TRANSCRIBE_AUDIO_BYTES) {
            return res.status(413).json({
                success: false,
                message: 'حجم التسجيل يتجاوز الحد الأقصى المدعوم للتفريغ (200 ميجابايت).'
            });
        }

        const originalBytes = fileBuffer.length;
        const mimeType = String(audio.mime_type || 'audio/mpeg').split(';')[0].trim();
        const directEligible = isCohereSupportedAudio(audio.file_name, mimeType);
        const uploadFileName = getCohereUploadFileName(audio.file_name, mimeType);

        const transcription = await transcribeAudio({
            fileBuffer,
            fileName: audio.file_name,
            mimeType,
            apiKey: process.env.COHERE_API_KEY,
            directEligible,
            directFileName: uploadFileName,
            directMimeType: mimeType,
            lectureId,
            logger: console,
            releaseInputBuffer: () => {
                fileBuffer = null;
                if (fileResult.rows[0]) {
                    fileResult.rows[0].file_data = null;
                }
                fileResult.rows = [];
            },
            onProgress: event => {
                if (!event) {
                    return;
                }

                if (event.type === 'normalized') {
                    console.log('تم تطبيع الصوت للتفريغ:', {
                        lectureId,
                        durationSeconds: event.durationSeconds,
                        bytes: event.bytes,
                        plannedChunks: event.plannedChunks
                    });
                } else if (event.type === 'chunk') {
                    console.log('معالجة مقطع تفريغ:', {
                        lectureId,
                        chunk: event.index,
                        total: event.total,
                        start: event.start,
                        end: event.end,
                        bytes: event.bytes
                    });
                }
            }
        });

        const updateResult = await pool.query(
            `UPDATE lectures
             SET transcript = $1, updated_at = NOW()
             WHERE id = $2
             RETURNING id, length(transcript) AS characters`,
            [transcription.transcript, lectureId]
        );

        if (updateResult.rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: 'المحاضرة غير موجودة.'
            });
        }

        console.log('تم حفظ النص المفرغ:', {
            lectureId,
            bytes: originalBytes,
            characters: updateResult.rows[0].characters,
            chunks: transcription.chunks,
            split: transcription.split,
            mode: transcription.mode
        });

        return res.json({
            success: true,
            message: 'تم تفريغ النص وحفظه بنجاح',
            lecture_id: updateResult.rows[0].id,
            characters: updateResult.rows[0].characters,
            transcript: transcription.transcript,
            chunks: transcription.chunks,
            split: transcription.split
        });

    } catch (error) {
        console.error('خطأ في مسار التفريغ الصوتي:', {
            name: error.name,
            message: error.message
        });

        if (error instanceof TranscriptionError || (error && error.name === 'TranscriptionError')) {
            if (error.retryAfter) {
                res.setHeader('Retry-After', String(error.retryAfter));
            }

            return res.status(error.statusCode || 500).json({
                success: false,
                message: error.message,
                ...(error.chunkIndex ? { chunk_index: error.chunkIndex } : {}),
                ...(error.retryAfter ? { retry_after: error.retryAfter } : {})
            });
        }

        if (error.code === '22P02') {
            return res.status(400).json({
                success: false,
                message: 'معرّف المحاضرة غير صالح'
            });
        }

        if (error.name === 'TimeoutError' || error.name === 'AbortError') {
            return res.status(504).json({
                success: false,
                message: 'انتهت مهلة الاتصال بخدمة التفريغ الصوتي.'
            });
        }

        res.status(500).json({
            success: false,
            message: 'تعذر إتمام عملية التفريغ الصوتي.'
        });
    } finally {
        if (releaseTranscriptionSlot) {
            releaseTranscriptionSlot();
        }
    }
});

// ===== تلخيص المحاضرة عبر Gemini API =====

const activeSummarizations = new Set();

app.post('/lectures/:id/summarize', async (req, res) => {
    const lectureId = req.params.id;
    let slotAcquired = false;

    try {
        const userId = getAuthenticatedUserId(req, res);
        if (!userId) return;

        if (!process.env.GEMINI_API_KEY) {
            return res.status(500).json({
                success: false,
                message: 'خدمة التلخيص غير مهيأة على الخادم.'
            });
        }

        const lectureResult = await pool.query(
            `SELECT l.id,
                    l.name AS lecture_name,
                    l.transcript,
                    s.name AS subject_name
             FROM lectures l
             JOIN subjects s ON s.id = l.subject_id
             WHERE l.id = $1
               AND s.user_id = $2`,
            [lectureId, userId]
        );

        if (lectureResult.rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: 'المحاضرة غير موجودة أو لا تملك صلاحية الوصول إليها'
            });
        }

        const lecture = lectureResult.rows[0];
        const transcript = String(lecture.transcript || '').trim();

        if (!transcript) {
            return res.status(400).json({
                success: false,
                message: 'لا يوجد نص مفرغ لهذه المحاضرة بعد. يرجى تفريغ المحاضرة أولاً.'
            });
        }

        if (activeSummarizations.has(lectureId)) {
            return res.status(409).json({
                success: false,
                message: 'جاري تلخيص هذه المحاضرة بالفعل. يرجى الانتظار حتى انتهاء العملية الحالية.'
            });
        }

        activeSummarizations.add(lectureId);
        slotAcquired = true;

        const result = await summarizeLectureTranscript({
            transcript,
            lectureName: lecture.lecture_name,
            subjectName: lecture.subject_name,
            apiKey: process.env.GEMINI_API_KEY
        });

        const updateResult = await pool.query(
            `UPDATE lectures
             SET summary = $1, updated_at = NOW()
             WHERE id = $2
             RETURNING id, length(summary) AS characters`,
            [result.summary, lectureId]
        );

        if (updateResult.rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: 'المحاضرة غير موجودة.'
            });
        }

        return res.json({
            success: true,
            message: 'تم تلخيص المحاضرة وحفظ الملخص بنجاح',
            lecture_id: updateResult.rows[0].id,
            characters: updateResult.rows[0].characters,
            summary: result.summary,
            model: result.model
        });
    } catch (error) {
        console.error('خطأ في مسار تلخيص المحاضرة:', {
            name: error && error.name,
            message: error && error.message
        });

        if (error instanceof GeminiStudyError || (error && error.name === 'GeminiStudyError')) {
            if (error.retryAfter) {
                res.setHeader('Retry-After', String(error.retryAfter));
            }

            return res.status(error.statusCode || 500).json({
                success: false,
                code: error.code,
                message: error.message,
                ...(error.retryAfter ? { retry_after: error.retryAfter } : {})
            });
        }

        if (error && error.code === '22P02') {
            return res.status(400).json({
                success: false,
                message: 'معرّف المحاضرة غير صالح'
            });
        }

        res.status(500).json({
            success: false,
            message: 'تعذر إتمام عملية تلخيص المحاضرة.'
        });
    } finally {
        if (slotAcquired) {
            activeSummarizations.delete(lectureId);
        }
    }
});

// ===== الامتحانات التفاعلية عبر Gemini API وحفظها في قاعدة البيانات =====

const activeQuizGenerations = new Set();

function handleGeminiRouteError(res, error, fallbackMessage, invalidIdMessage) {
    if (error instanceof GeminiStudyError || (error && error.name === 'GeminiStudyError')) {
        if (error.retryAfter) {
            res.setHeader('Retry-After', String(error.retryAfter));
        }

        return res.status(error.statusCode || 500).json({
            success: false,
            code: error.code,
            message: error.message,
            ...(error.retryAfter ? { retry_after: error.retryAfter } : {})
        });
    }

    if (error && error.code === '22P02') {
        return res.status(400).json({
            success: false,
            message: invalidIdMessage
        });
    }

    return res.status(500).json({
        success: false,
        message: fallbackMessage
    });
}

app.post('/lectures/:id/quizzes', async (req, res) => {
    const lectureId = req.params.id;
    let slotAcquired = false;

    try {
        const userId = getAuthenticatedUserId(req, res);
        if (!userId) return;

        if (!process.env.GEMINI_API_KEY) {
            return res.status(500).json({
                success: false,
                message: 'خدمة إنشاء الامتحانات غير مهيأة على الخادم.'
            });
        }

        const lectureResult = await pool.query(
            `SELECT l.id,
                    l.name AS lecture_name,
                    l.transcript,
                    s.name AS subject_name
             FROM lectures l
             JOIN subjects s ON s.id = l.subject_id
             WHERE l.id = $1
               AND s.user_id = $2`,
            [lectureId, userId]
        );

        if (lectureResult.rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: 'المحاضرة غير موجودة أو لا تملك صلاحية الوصول إليها'
            });
        }

        const lecture = lectureResult.rows[0];
        const transcript = String(lecture.transcript || '').trim();

        if (!transcript) {
            return res.status(400).json({
                success: false,
                message: 'لا يوجد نص مفرغ لهذه المحاضرة بعد. يرجى تفريغ المحاضرة أولاً.'
            });
        }

        if (activeQuizGenerations.has(lectureId)) {
            return res.status(409).json({
                success: false,
                message: 'جاري إنشاء امتحان لهذه المحاضرة بالفعل. يرجى الانتظار قليلاً.'
            });
        }

        activeQuizGenerations.add(lectureId);
        slotAcquired = true;

        const existingResult = await pool.query(
            `SELECT questions_json
             FROM lecture_quizzes
             WHERE lecture_id = $1 AND user_id = $2
             ORDER BY created_at DESC
             LIMIT 3`,
            [lectureId, userId]
        );

        const countResult = await pool.query(
            `SELECT COUNT(*)::int AS total
             FROM lecture_quizzes
             WHERE lecture_id = $1 AND user_id = $2`,
            [lectureId, userId]
        );

        const previousQuestions = [];
        for (const row of existingResult.rows) {
            const list = Array.isArray(row.questions_json) ? row.questions_json : [];
            for (const q of list) {
                if (q && typeof q.q === 'string' && q.q.trim()) {
                    previousQuestions.push(q.q.trim());
                }
            }
        }

        const nextNumber = (countResult.rows[0] ? Number(countResult.rows[0].total) : 0) + 1;
        const requestedCount = req.body && req.body.questionCount ? Number(req.body.questionCount) : 5;

        const generated = await generateLectureQuiz({
            transcript,
            lectureName: lecture.lecture_name,
            subjectName: lecture.subject_name,
            questionCount: requestedCount,
            previousQuestions,
            variationSeed: `${Date.now()}-${nextNumber}`,
            apiKey: process.env.GEMINI_API_KEY
        });

        const title = `امتحان رقم ${nextNumber}`;

        const insertResult = await pool.query(
            `INSERT INTO lecture_quizzes (lecture_id, user_id, title, questions_json, total_questions)
             VALUES ($1, $2, $3, $4::jsonb, $5)
             RETURNING id, lecture_id, title, questions_json, answers_json, score, total_questions, submitted_at, created_at`,
            [
                lectureId,
                userId,
                title,
                JSON.stringify(generated.questions),
                generated.totalQuestions
            ]
        );

        return res.status(201).json({
            success: true,
            message: 'تم إنشاء الامتحان التفاعلي وحفظه بنجاح',
            quiz: insertResult.rows[0],
            model: generated.model
        });
    } catch (error) {
        console.error('خطأ في إنشاء الامتحان:', {
            name: error && error.name,
            message: error && error.message
        });

        return handleGeminiRouteError(
            res,
            error,
            'تعذر إنشاء الامتحان التفاعلي حالياً.',
            'معرّف المحاضرة غير صالح'
        );
    } finally {
        if (slotAcquired) {
            activeQuizGenerations.delete(lectureId);
        }
    }
});

app.get('/lectures/:id/quizzes', async (req, res) => {
    try {
        const userId = getAuthenticatedUserId(req, res);
        if (!userId) return;

        const lectureId = req.params.id;

        const ownerResult = await pool.query(
            `SELECT l.id
             FROM lectures l
             JOIN subjects s ON s.id = l.subject_id
             WHERE l.id = $1 AND s.user_id = $2`,
            [lectureId, userId]
        );

        if (ownerResult.rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: 'المحاضرة غير موجودة أو لا تملك صلاحية الوصول إليها'
            });
        }

        const quizzesResult = await pool.query(
            `SELECT id, lecture_id, title, questions_json, answers_json, score, total_questions, submitted_at, created_at
             FROM lecture_quizzes
             WHERE lecture_id = $1 AND user_id = $2
             ORDER BY created_at DESC`,
            [lectureId, userId]
        );

        return res.json({
            success: true,
            quizzes: quizzesResult.rows
        });
    } catch (error) {
        console.error('خطأ في جلب الامتحانات:', error);

        if (error && error.code === '22P02') {
            return res.status(400).json({
                success: false,
                message: 'معرّف المحاضرة غير صالح'
            });
        }

        return res.status(500).json({
            success: false,
            message: 'تعذر تحميل الامتحانات السابقة.'
        });
    }
});

app.post('/quizzes/:quizId/submit', async (req, res) => {
    try {
        const userId = getAuthenticatedUserId(req, res);
        if (!userId) return;

        const quizId = req.params.quizId;
        const rawAnswers = req.body && req.body.answers;

        if (!Array.isArray(rawAnswers)) {
            return res.status(400).json({
                success: false,
                message: 'يرجى إرسال مصفوفة الإجابات.'
            });
        }

        const quizResult = await pool.query(
            `SELECT id, lecture_id, title, questions_json, total_questions
             FROM lecture_quizzes
             WHERE id = $1 AND user_id = $2`,
            [quizId, userId]
        );

        if (quizResult.rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: 'الامتحان غير موجود أو لا تملك صلاحية الوصول إليه'
            });
        }

        const quiz = quizResult.rows[0];
        const questions = Array.isArray(quiz.questions_json) ? quiz.questions_json : [];

        const normalizedAnswers = questions.map((q, index) => {
            const val = rawAnswers[index];
            if (val === null || val === undefined || val === '') {
                return null;
            }
            const parsed = Number(val);
            const optionCount = Array.isArray(q.options) ? q.options.length : 0;
            if (!Number.isInteger(parsed) || parsed < 0 || parsed >= optionCount) {
                return null;
            }
            return parsed;
        });

        let score = 0;
        questions.forEach((q, index) => {
            if (normalizedAnswers[index] !== null && normalizedAnswers[index] === q.answer) {
                score += 1;
            }
        });

        const updateResult = await pool.query(
            `UPDATE lecture_quizzes
             SET answers_json = $1::jsonb,
                 score = $2,
                 submitted_at = NOW(),
                 updated_at = NOW()
             WHERE id = $3 AND user_id = $4
             RETURNING id, lecture_id, title, questions_json, answers_json, score, total_questions, submitted_at, created_at`,
            [JSON.stringify(normalizedAnswers), score, quizId, userId]
        );

        return res.json({
            success: true,
            message: 'تم تسليم الامتحان وحساب النتيجة بنجاح',
            quiz: updateResult.rows[0]
        });
    } catch (error) {
        console.error('خطأ في تسليم الامتحان:', error);

        if (error && error.code === '22P02') {
            return res.status(400).json({
                success: false,
                message: 'معرّف الامتحان غير صالح'
            });
        }

        return res.status(500).json({
            success: false,
            message: 'تعذر حفظ نتيجة الامتحان.'
        });
    }
});

// ===== تصدير النص المفرغ بصيغتي Word و PDF =====

function sanitizeDownloadName(name, fallback) {
    const cleaned = String(name || '')
        .replace(/[\\/:*?"<>|\r\n\t]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 80);

    return cleaned || fallback;
}

function sendDocumentBuffer(res, buffer, fileName, contentType) {
    const encodedName = encodeURIComponent(fileName);

    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Length', buffer.length);
    res.setHeader(
        'Content-Disposition',
        `attachment; filename="${encodedName}"; filename*=UTF-8''${encodedName}`
    );
    res.setHeader('Cache-Control', 'no-store');
    res.end(buffer);
}

async function loadLectureTranscript(req, res) {
    const token = getBearerToken(req);

    if (!token) {
        res.status(401).json({
            success: false,
            message: 'يجب تسجيل الدخول أولاً'
        });
        return null;
    }

    let decoded;
    try {
        decoded = jwt.verify(token, process.env.JWT_SECRET);
    } catch (jwtError) {
        res.status(401).json({
            success: false,
            message: 'جلسة الدخول غير صالحة أو منتهية، يرجى إعادة تسجيل الدخول'
        });
        return null;
    }

    const userId = decoded && decoded.id;
    if (!userId) {
        res.status(401).json({
            success: false,
            message: 'بيانات المستخدم في الجلسة غير صالحة'
        });
        return null;
    }

    const lectureId = req.params.id;
    let result;

    try {
        result = await pool.query(
            `SELECT l.id,
                    l.name AS lecture_name,
                    l.transcript,
                    l.created_at,
                    s.name AS subject_name
             FROM lectures l
             JOIN subjects s ON s.id = l.subject_id
             WHERE l.id = $1
               AND s.user_id = $2`,
            [lectureId, userId]
        );
    } catch (error) {
        if (error.code === '22P02') {
            res.status(400).json({
                success: false,
                message: 'معرّف المحاضرة غير صالح'
            });
            return null;
        }

        throw error;
    }

    if (result.rows.length === 0) {
        res.status(404).json({
            success: false,
            message: 'المحاضرة غير موجودة أو لا تملك صلاحية الوصول إليها'
        });
        return null;
    }

    const lecture = result.rows[0];

    if (!String(lecture.transcript || '').trim()) {
        res.status(404).json({
            success: false,
            message: 'لا يوجد نص مفرغ لهذه المحاضرة بعد'
        });
        return null;
    }

    return lecture;
}

function handleExportError(res, error, format) {
    console.error('خطأ في تصدير النص (' + format + '):', {
        name: error && error.name,
        message: error && error.message,
        code: error && error.code
    });

    if (res.headersSent) {
        try {
            res.end();
        } catch (closeError) {
            // تجاهل
        }
        return;
    }

    if (error instanceof DocumentExportError || (error && error.name === 'DocumentExportError')) {
        return res.status(error.statusCode || 500).json({
            success: false,
            code: error.code,
            message: error.message
        });
    }

    res.status(500).json({
        success: false,
        message: format === 'pdf' ? 'تعذر إنشاء ملف PDF.' : 'تعذر إنشاء ملف Word.'
    });
}

app.get('/lectures/:id/transcript.docx', async (req, res) => {
    try {
        const lecture = await loadLectureTranscript(req, res);
        if (!lecture) {
            return;
        }

        const buffer = await buildTranscriptDocx({
            title: lecture.lecture_name,
            subject: lecture.subject_name,
            transcript: lecture.transcript,
            date: lecture.created_at
        });

        const fileName = sanitizeDownloadName(lecture.lecture_name, 'محاضرة') + '.docx';

        sendDocumentBuffer(
            res,
            buffer,
            fileName,
            'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
        );
    } catch (error) {
        handleExportError(res, error, 'docx');
    }
});

app.get('/lectures/:id/transcript.pdf', async (req, res) => {
    try {
        const lecture = await loadLectureTranscript(req, res);
        if (!lecture) {
            return;
        }

        const buffer = await buildTranscriptPdf({
            title: lecture.lecture_name,
            subject: lecture.subject_name,
            transcript: lecture.transcript,
            date: lecture.created_at
        });

        const fileName = sanitizeDownloadName(lecture.lecture_name, 'محاضرة') + '.pdf';

        sendDocumentBuffer(res, buffer, fileName, 'application/pdf');
    } catch (error) {
        handleExportError(res, error, 'pdf');
    }
});

// حذف مقياس وجميع بياناته المرتبطة من قاعدة البيانات (مع التحقق من JWT وملكية المقياس)
app.delete('/subjects/:id', async (req, res) => {
    let client;

    try {
        const authHeader = req.headers.authorization || '';
        const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;

        if (!token) {
            return res.status(401).json({
                success: false,
                message: 'يجب تسجيل الدخول أولاً'
            });
        }

        let decoded;
        try {
            decoded = jwt.verify(token, process.env.JWT_SECRET);
        } catch (jwtError) {
            return res.status(401).json({
                success: false,
                message: 'جلسة الدخول غير صالحة أو منتهية، يرجى إعادة تسجيل الدخول'
            });
        }

        const userId = decoded && decoded.id;
        if (!userId) {
            return res.status(401).json({
                success: false,
                message: 'بيانات المستخدم في الجلسة غير صالحة'
            });
        }

        const { id } = req.params;
        client = await pool.connect();

        await client.query('BEGIN');

        const result = await client.query(
            'DELETE FROM subjects WHERE id = $1 AND user_id = $2 RETURNING id',
            [id, userId]
        );

        if (result.rowCount === 0) {
            await client.query('ROLLBACK');

            return res.status(404).json({
                success: false,
                message: 'المقياس غير موجود أو لا تملك صلاحية حذفه'
            });
        }

        await client.query('COMMIT');

        res.json({
            success: true,
            message: 'تم حذف المقياس وجميع بياناته المرتبطة بنجاح'
        });

    } catch (error) {
        if (client) {
            try {
                await client.query('ROLLBACK');
            } catch (rollbackError) {
                console.error(rollbackError);
            }
        }
        console.error(error);

        if (error.code === '22P02') {
            return res.status(400).json({
                success: false,
                message: 'معرّف المقياس غير صالح'
            });
        }

        res.status(500).json({
            success: false,
            message: 'تعذر حذف المقياس'
        });

    } finally {
        if (client) {
            client.release();
        }
    }
});
// حذف محاضرة وجميع بياناتها المرتبطة من قاعدة البيانات
app.delete('/lectures/:id', async (req, res) => {
    let client;

    try {
        const { id } = req.params;
        client = await pool.connect();

        await client.query('BEGIN');

        // حذف ملفات المحاضرة المسجلة في قاعدة البيانات
        await client.query(
            'DELETE FROM lecture_files WHERE lecture_id = $1',
            [id]
        );

        // حذف الملاحظات
        await client.query(
            'DELETE FROM lecture_notes WHERE lecture_id = $1',
            [id]
        );

        // حذف محاولات الاختبار
        await client.query(
            'DELETE FROM quiz_attempts WHERE lecture_id = $1',
            [id]
        );

        // حذف المحاضرة نفسها
        const result = await client.query(
            'DELETE FROM lectures WHERE id = $1 RETURNING id',
            [id]
        );

        if (result.rowCount === 0) {
            await client.query('ROLLBACK');

            return res.status(404).json({
                success: false,
                message: 'المحاضرة غير موجودة'
            });
        }

        await client.query('COMMIT');

        res.json({
            success: true,
            message: 'تم حذف المحاضرة وبياناتها بنجاح'
        });

    } catch (error) {
        if (client) {
            try {
                await client.query('ROLLBACK');
            } catch (rollbackError) {
                console.error(rollbackError);
            }
        }
        console.error(error);

        if (error.code === '22P02') {
            return res.status(400).json({
                success: false,
                message: 'معرّف المحاضرة غير صالح'
            });
        }

        res.status(500).json({
            success: false,
            message: 'تعذر حذف المحاضرة'
        });

    } finally {
        if (client) {
            client.release();
        }
    }
});

app.get('/who-is-this-server', (req, res) => {
    res.json({
        server: 'MAHADARATI-2026',
        message: 'هذا هو خادم محاضراتي'
    });
});
app.get('/test-db', async (req, res) => {
    try {
        const result = await pool.query('SELECT NOW()');
        res.json({
            success: true,
            message: 'Database connected successfully!',
            time: result.rows[0].now
        });
    } catch (error) {
        console.error(error);
        res.status(500).json({
            success: false,
            message: 'Database connection failed'
        });
    }
});

app.listen(process.env.PORT || 3000, () => {
    console.log('Server running on port 3000');
});

// إغلاق متصفح توليد PDF عند إيقاف الخادم حتى لا تبقى عمليات معلقة
['SIGINT', 'SIGTERM'].forEach(signal => {
    process.once(signal, async () => {
        try {
            await shutdownDocumentExport();
        } catch (error) {
            // تجاهل أخطاء الإغلاق
        }

        process.exit(0);
    });
});