'use strict';

/**
 * توليد ملفات نص المحاضرة المفرغ بصيغتي Word (DOCX) و PDF.
 *
 * التنسيق المعتمد في الملفين:
 *  - الخط: Traditional Arabic
 *  - النص العادي: 14pt، العناوين: 16pt غامق
 *  - الورق: A4، الهوامش: 2.5 سم من الجهات الأربع
 *  - الاتجاه: RTL، المحاذاة: ضبط، تباعد الأسطر: 1.5
 *  - بادئة السطر الأول: 1 سم، ترقيم الصفحات أسفل الصفحة
 */

const fs = require('node:fs');
const path = require('node:path');

const {
    AlignmentType,
    BorderStyle,
    Document,
    Footer,
    HeadingLevel,
    LineRuleType,
    PageNumber,
    Packer,
    Paragraph,
    TextRun,
    convertMillimetersToTwip
} = require('docx');

/* ===== ثوابت التنسيق ===== */

const FONT_FAMILY = 'Traditional Arabic';

const BODY_SIZE = 28;        // 14pt بوحدة أنصاف النقاط
const HEADING_SIZE = 32;     // 16pt
const FOOTER_SIZE = 24;      // 12pt

const LINE_SPACING = 360;    // 1.5 سطر (240 = سطر واحد)
const SPACE_AFTER = 120;     // 6pt بين الفقرات

const PAGE_MARGIN = convertMillimetersToTwip(25);   // 2.5 سم
const FIRST_LINE_INDENT = convertMillimetersToTwip(10); // 1 سم
const A4_WIDTH = convertMillimetersToTwip(210);
const A4_HEIGHT = convertMillimetersToTwip(297);

const MAX_PARAGRAPH_LENGTH = 900;

const FONT_FILES = {
    normal: 'C:\\Windows\\Fonts\\trado.ttf',
    bold: 'C:\\Windows\\Fonts\\tradbdo.ttf'
};

/* ===== أخطاء التصدير ===== */

class DocumentExportError extends Error {
    constructor(message, options = {}) {
        super(message);
        this.name = 'DocumentExportError';
        this.statusCode = options.statusCode || 500;
        this.code = options.code || 'DOCUMENT_EXPORT_FAILED';
        if (options.cause) {
            this.cause = options.cause;
        }
    }
}

/* ===== معالجة النص ===== */

function normalizeTranscript(raw) {
    let text = String(raw == null ? '' : raw);

    text = text.replace(/^\uFEFF/, '');
    text = text.replace(/\r\n?/g, '\n');
    text = text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ');
    text = text.replace(/[ \t]+\n/g, '\n');
    text = text.replace(/\n{3,}/g, '\n\n');

    return text.trim();
}

function countWords(text) {
    const matches = String(text || '').match(/[^\s]+/g);
    return matches ? matches.length : 0;
}

/**
 * يجمع الأسطر المكسورة تلقائياً في فقرة واحدة، ويحافظ على الفقرات الحقيقية.
 */
function groupLines(lines) {
    const groups = [];
    let current = '';
    let standalone = true;

    for (const line of lines) {
        const trimmed = line.trim();

        if (!trimmed) {
            if (current) {
                groups.push({ text: current, standalone });
                current = '';
            }
            continue;
        }

        if (!current) {
            current = trimmed;
            standalone = true;
            continue;
        }

        const previousEndsSentence = /[.؟!…:;،]\s*$/.test(current);

        if (previousEndsSentence) {
            groups.push({ text: current, standalone });
            current = trimmed;
            standalone = true;
        } else {
            current = current + ' ' + trimmed;
            standalone = false;
        }
    }

    if (current) {
        groups.push({ text: current, standalone });
    }

    return groups;
}

function splitAtSentenceBoundaries(text, maxLength) {
    const sentences = String(text).split(/(?<=[.؟!…])\s+/u);
    const parts = [];
    let current = '';

    for (const sentence of sentences) {
        const piece = sentence.trim();

        if (!piece) {
            continue;
        }

        if (!current) {
            current = piece;
            continue;
        }

        if ((current + ' ' + piece).length <= maxLength) {
            current = current + ' ' + piece;
        } else {
            parts.push(current);
            current = piece;
        }
    }

    if (current) {
        parts.push(current);
    }

    return parts;
}

function hardWrap(text, maxLength) {
    const parts = [];
    let rest = String(text).trim();

    while (rest.length > maxLength) {
        let cut = rest.lastIndexOf(' ', maxLength);

        if (cut < Math.floor(maxLength * 0.5)) {
            cut = maxLength;
        }

        parts.push(rest.slice(0, cut).trim());
        rest = rest.slice(cut).trim();
    }

    if (rest) {
        parts.push(rest);
    }

    return parts;
}

function splitLongParagraph(text, maxLength) {
    if (text.length <= maxLength) {
        return [text];
    }

    const parts = [];

    for (const sentenceGroup of splitAtSentenceBoundaries(text, maxLength)) {
        if (sentenceGroup.length <= maxLength) {
            parts.push(sentenceGroup);
        } else {
            parts.push(...hardWrap(sentenceGroup, maxLength));
        }
    }

    return parts.filter(Boolean);
}

function looksLikeHeading(text, standalone) {
    if (!standalone) {
        return false;
    }

    const value = String(text).trim();

    if (value.length < 2 || value.length > 60) {
        return false;
    }

    if (/[.؟!…:;،,]\s*$/.test(value)) {
        return false;
    }

    // لا نعتبر السطر عنواناً إن كان يبدأ بعلامة ترقيم أو يحتوي رابطاً
    if (/^[)\]}"'«»\-–—]/.test(value) || /https?:\/\//i.test(value)) {
        return false;
    }

    return true;
}

/**
 * يحوّل النص الخام إلى فقرات جاهزة للعرض.
 * كل عنصر: { text, heading }
 */
function buildParagraphs(raw) {
    const normalized = normalizeTranscript(raw);

    if (!normalized) {
        return [];
    }

    const lines = normalized.split('\n');
    const blocks = groupLines(lines);
    const paragraphs = [];

    for (const block of blocks) {
        const heading = looksLikeHeading(block.text, block.standalone);

        if (heading) {
            paragraphs.push({ text: block.text.trim(), heading: true });
            continue;
        }

        for (const piece of splitLongParagraph(block.text, MAX_PARAGRAPH_LENGTH)) {
            paragraphs.push({ text: piece.trim(), heading: false });
        }
    }

    return paragraphs.filter(item => item.text);
}

/* ===== بيانات المستند ===== */

function formatDate(value) {
    const date = value ? new Date(value) : new Date();

    if (Number.isNaN(date.getTime())) {
        return '';
    }

    try {
        return new Intl.DateTimeFormat('ar', {
            day: 'numeric',
            month: 'long',
            year: 'numeric',
            numberingSystem: 'latn',
            calendar: 'gregory'
        }).format(date);
    } catch (error) {
        return date.toISOString().slice(0, 10);
    }
}

function buildDocumentMeta(input = {}) {
    const transcript = normalizeTranscript(input.transcript);

    return {
        transcript,
        title: String(input.title || 'محاضرة').trim() || 'محاضرة',
        subject: String(input.subject || '').trim(),
        dateLabel: formatDate(input.date),
        wordCount: countWords(transcript),
        paragraphs: buildParagraphs(transcript)
    };
}

function escapeHtml(value) {
    return String(value == null ? '' : value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

/* ===== Word (DOCX) ===== */

function fontAttributes() {
    return {
        ascii: FONT_FAMILY,
        hAnsi: FONT_FAMILY,
        cs: FONT_FAMILY
    };
}

function buildRun(text, options = {}) {
    const size = options.size || BODY_SIZE;

    return new TextRun({
        text: String(text == null ? '' : text),
        font: fontAttributes(),
        size,
        sizeComplexScript: size,
        bold: Boolean(options.bold),
        boldComplexScript: Boolean(options.bold),
        rightToLeft: true,
        color: options.color || '000000'
    });
}

function buildBodyParagraph(text, options = {}) {
    const indent = options.indent === false
        ? undefined
        : { firstLine: FIRST_LINE_INDENT };

    return new Paragraph({
        bidirectional: true,
        alignment: options.alignment || AlignmentType.JUSTIFIED,
        spacing: {
            line: LINE_SPACING,
            lineRule: LineRuleType.AUTO,
            before: options.before || 0,
            after: options.after == null ? SPACE_AFTER : options.after
        },
        indent,
        keepNext: Boolean(options.keepNext),
        children: [buildRun(text, options)]
    });
}

function buildFooter() {
    return new Footer({
        children: [
            new Paragraph({
                bidirectional: true,
                alignment: AlignmentType.CENTER,
                spacing: { line: 240, lineRule: LineRuleType.AUTO, before: 0, after: 0 },
                children: [
                    new TextRun({
                        children: ['صفحة ', PageNumber.CURRENT, ' من ', PageNumber.TOTAL_PAGES],
                        font: fontAttributes(),
                        size: FOOTER_SIZE,
                        sizeComplexScript: FOOTER_SIZE,
                        rightToLeft: true,
                        color: '555555'
                    })
                ]
            })
        ]
    });
}

async function buildTranscriptDocx(input = {}) {
    const meta = buildDocumentMeta(input);

    if (!meta.transcript) {
        throw new DocumentExportError('لا يوجد نص مفرغ لإنشاء ملف Word.', {
            statusCode: 404,
            code: 'TRANSCRIPT_EMPTY'
        });
    }

    const children = [];

    children.push(new Paragraph({
        bidirectional: true,
        alignment: AlignmentType.CENTER,
        heading: HeadingLevel.HEADING_1,
        spacing: { line: LINE_SPACING, lineRule: LineRuleType.AUTO, before: 0, after: 120 },
        children: [buildRun(meta.title, { size: HEADING_SIZE, bold: true })]
    }));

    const metaParts = [];

    if (meta.subject) {
        metaParts.push('المقياس: ' + meta.subject);
    }

    if (meta.dateLabel) {
        metaParts.push('التاريخ: ' + meta.dateLabel);
    }

    metaParts.push('عدد الكلمات: ' + meta.wordCount);

    children.push(new Paragraph({
        bidirectional: true,
        alignment: AlignmentType.CENTER,
        spacing: { line: LINE_SPACING, lineRule: LineRuleType.AUTO, before: 0, after: 160 },
        children: [buildRun(metaParts.join('  •  '), { color: '444444' })]
    }));

    children.push(new Paragraph({
        bidirectional: true,
        alignment: AlignmentType.CENTER,
        spacing: { line: 240, lineRule: LineRuleType.AUTO, before: 0, after: 240 },
        border: {
            bottom: {
                style: BorderStyle.SINGLE,
                size: 6,
                color: '999999',
                space: 1
            }
        },
        children: []
    }));

    children.push(new Paragraph({
        bidirectional: true,
        alignment: AlignmentType.START,
        heading: HeadingLevel.HEADING_2,
        keepNext: true,
        spacing: { line: LINE_SPACING, lineRule: LineRuleType.AUTO, before: 0, after: 160 },
        children: [buildRun('النص المفرغ', { size: HEADING_SIZE, bold: true })]
    }));

    for (const item of meta.paragraphs) {
        if (item.heading) {
            children.push(new Paragraph({
                bidirectional: true,
                alignment: AlignmentType.START,
                heading: HeadingLevel.HEADING_3,
                keepNext: true,
                spacing: {
                    line: LINE_SPACING,
                    lineRule: LineRuleType.AUTO,
                    before: 240,
                    after: 120
                },
                children: [buildRun(item.text, { size: HEADING_SIZE, bold: true })]
            }));
        } else {
            children.push(buildBodyParagraph(item.text));
        }
    }

    const document = new Document({
        creator: 'محاضراتي',
        title: meta.title,
        subject: meta.subject || 'نص محاضرة مفرغ',
        description: 'نص المحاضرة المفرغ - منصة محاضراتي',
        styles: {
            default: {
                document: {
                    run: {
                        font: fontAttributes(),
                        size: BODY_SIZE,
                        sizeComplexScript: BODY_SIZE,
                        rightToLeft: true
                    },
                    paragraph: {
                        bidirectional: true,
                        alignment: AlignmentType.JUSTIFIED,
                        spacing: { line: LINE_SPACING, lineRule: LineRuleType.AUTO }
                    }
                },
                heading1: {
                    run: {
                        font: fontAttributes(),
                        size: HEADING_SIZE,
                        sizeComplexScript: HEADING_SIZE,
                        bold: true,
                        boldComplexScript: true,
                        color: '000000',
                        rightToLeft: true
                    },
                    paragraph: {
                        bidirectional: true,
                        alignment: AlignmentType.CENTER,
                        spacing: { line: LINE_SPACING, lineRule: LineRuleType.AUTO }
                    }
                },
                heading2: {
                    run: {
                        font: fontAttributes(),
                        size: HEADING_SIZE,
                        sizeComplexScript: HEADING_SIZE,
                        bold: true,
                        boldComplexScript: true,
                        color: '000000',
                        rightToLeft: true
                    },
                    paragraph: {
                        bidirectional: true,
                        alignment: AlignmentType.START,
                        spacing: { line: LINE_SPACING, lineRule: LineRuleType.AUTO }
                    }
                },
                heading3: {
                    run: {
                        font: fontAttributes(),
                        size: HEADING_SIZE,
                        sizeComplexScript: HEADING_SIZE,
                        bold: true,
                        boldComplexScript: true,
                        color: '000000',
                        rightToLeft: true
                    },
                    paragraph: {
                        bidirectional: true,
                        alignment: AlignmentType.START,
                        spacing: { line: LINE_SPACING, lineRule: LineRuleType.AUTO }
                    }
                }
            }
        },
        sections: [{
            properties: {
                page: {
                    size: { width: A4_WIDTH, height: A4_HEIGHT },
                    margin: {
                        top: PAGE_MARGIN,
                        right: PAGE_MARGIN,
                        bottom: PAGE_MARGIN,
                        left: PAGE_MARGIN,
                        header: convertMillimetersToTwip(12),
                        footer: convertMillimetersToTwip(12)
                    }
                }
            },
            footers: {
                default: buildFooter()
            },
            children
        }]
    });

    return Packer.toBuffer(document);
}

/* ===== PDF ===== */

let embeddedFontCache = null;

function readFontBase64(filePath) {
    try {
        return fs.readFileSync(filePath).toString('base64');
    } catch (error) {
        return null;
    }
}

function getEmbeddedFontCss() {
    if (embeddedFontCache !== null) {
        return embeddedFontCache;
    }

    const normal = readFontBase64(FONT_FILES.normal);
    const bold = readFontBase64(FONT_FILES.bold);
    const rules = [];

    if (normal) {
        rules.push(`@font-face{font-family:'Traditional Arabic';src:url(data:font/ttf;base64,${normal}) format('truetype');font-weight:400;font-style:normal;font-display:block;}`);
    }

    if (bold) {
        rules.push(`@font-face{font-family:'Traditional Arabic';src:url(data:font/ttf;base64,${bold}) format('truetype');font-weight:700;font-style:normal;font-display:block;}`);
    }

    embeddedFontCache = rules.join('\n');
    return embeddedFontCache;
}

function buildPdfHtml(meta) {
    const metaParts = [];

    if (meta.subject) {
        metaParts.push('المقياس: ' + escapeHtml(meta.subject));
    }

    if (meta.dateLabel) {
        metaParts.push('التاريخ: ' + escapeHtml(meta.dateLabel));
    }

    metaParts.push('عدد الكلمات: ' + meta.wordCount);

    const body = meta.paragraphs.map(item => {
        if (item.heading) {
            return `<h3>${escapeHtml(item.text)}</h3>`;
        }

        return `<p>${escapeHtml(item.text)}</p>`;
    }).join('\n');

    return `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8">
<title>${escapeHtml(meta.title)}</title>
<style>
${getEmbeddedFontCss()}
@page { size: A4; margin: 0; }
html, body { margin: 0; padding: 0; }
body {
  font-family: 'Traditional Arabic', 'Amiri', 'Segoe UI', Arial, sans-serif;
  font-size: 14pt;
  line-height: 1.5;
  direction: rtl;
  text-align: justify;
  color: #000;
  letter-spacing: normal;
  word-spacing: normal;
  -webkit-font-smoothing: antialiased;
  text-rendering: optimizeLegibility;
}
h1 {
  font-family: inherit;
  font-size: 16pt;
  font-weight: 700;
  line-height: 1.5;
  text-align: center;
  margin: 0 0 4pt;
}
.meta {
  font-size: 14pt;
  line-height: 1.5;
  text-align: center;
  color: #444;
  margin: 0 0 10pt;
}
.rule {
  border: 0;
  border-top: 1px solid #999;
  margin: 0 0 14pt;
}
h2 {
  font-family: inherit;
  font-size: 16pt;
  font-weight: 700;
  line-height: 1.5;
  text-align: start;
  margin: 0 0 10pt;
  page-break-after: avoid;
}
h3 {
  font-family: inherit;
  font-size: 16pt;
  font-weight: 700;
  line-height: 1.5;
  text-align: start;
  margin: 14pt 0 6pt;
  page-break-after: avoid;
}
p {
  margin: 0 0 8pt;
  text-indent: 1cm;
  text-align: justify;
  orphans: 2;
  widows: 2;
}
</style>
</head>
<body>
<h1>${escapeHtml(meta.title)}</h1>
<p class="meta">${metaParts.join(' &bull; ')}</p>
<hr class="rule">
<h2>النص المفرغ</h2>
${body}
</body>
</html>`;
}

const BROWSER_CANDIDATES = [
    process.env.CHROME_EXECUTABLE_PATH,
    process.env.PUPPETEER_EXECUTABLE_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
];

function findBrowserExecutable() {
    for (const candidate of BROWSER_CANDIDATES) {
        if (!candidate) {
            continue;
        }

        try {
            if (fs.existsSync(candidate)) {
                return candidate;
            }
        } catch (error) {
            // نتجاهل المسارات غير الصالحة ونكمل البحث
        }
    }

    return null;
}

let browserPromise = null;

function loadPuppeteer() {
    try {
        return require('puppeteer-core');
    } catch (error) {
        throw new DocumentExportError('مكتبة توليد PDF غير مثبتة على الخادم.', {
            statusCode: 503,
            code: 'PDF_RENDERER_MISSING',
            cause: error
        });
    }
}

async function getBrowser() {
    if (browserPromise) {
        return browserPromise;
    }

    const executablePath = findBrowserExecutable();

    if (!executablePath) {
        throw new DocumentExportError('لا يوجد متصفح Chromium متاح لتوليد ملف PDF على الخادم.', {
            statusCode: 503,
            code: 'PDF_RENDERER_UNAVAILABLE'
        });
    }

    const puppeteer = loadPuppeteer();

    browserPromise = puppeteer.launch({
        executablePath,
        headless: true,
        args: [
            '--no-sandbox',
            '--disable-setuid-sandbox',
            '--disable-dev-shm-usage',
            '--disable-gpu',
            '--no-first-run',
            '--no-default-browser-check',
            '--disable-extensions',
            '--disable-background-networking',
            '--font-render-hinting=none'
        ]
    }).then(browser => {
        browser.on('disconnected', () => {
            browserPromise = null;
        });

        return browser;
    }).catch(error => {
        browserPromise = null;
        throw new DocumentExportError('تعذر تشغيل محرك توليد PDF.', {
            statusCode: 503,
            code: 'PDF_RENDERER_FAILED',
            cause: error
        });
    });

    return browserPromise;
}

let footerTemplateCache = null;

function getFooterTemplate() {
    if (footerTemplateCache !== null) {
        return footerTemplateCache;
    }

    footerTemplateCache = `<style>${getEmbeddedFontCss()}</style>
<div style="width:100%;font-family:'Traditional Arabic','Segoe UI',Arial,sans-serif;font-size:10pt;color:#555;text-align:center;direction:rtl;padding:0 25mm;">
  صفحة <span class="pageNumber"></span> من <span class="totalPages"></span>
</div>`;

    return footerTemplateCache;
}

async function buildTranscriptPdf(input = {}) {
    const meta = buildDocumentMeta(input);

    if (!meta.transcript) {
        throw new DocumentExportError('لا يوجد نص مفرغ لإنشاء ملف PDF.', {
            statusCode: 404,
            code: 'TRANSCRIPT_EMPTY'
        });
    }

    const browser = await getBrowser();
    let page = null;

    try {
        page = await browser.newPage();
        page.setDefaultTimeout(45000);

        await page.setContent(buildPdfHtml(meta), { waitUntil: 'load' });

        try {
            await page.evaluate(() => (document.fonts && document.fonts.ready) ? document.fonts.ready.then(() => true) : true);
        } catch (error) {
            // تجاهل: بعض إصدارات Chromium لا تدعم document.fonts في وضع الطباعة
        }

        const pdf = await page.pdf({
            format: 'A4',
            printBackground: true,
            displayHeaderFooter: true,
            headerTemplate: '<div></div>',
            footerTemplate: getFooterTemplate(),
            margin: {
                top: '25mm',
                right: '25mm',
                bottom: '25mm',
                left: '25mm'
            }
        });

        return Buffer.from(pdf);
    } catch (error) {
        if (error instanceof DocumentExportError) {
            throw error;
        }

        throw new DocumentExportError('تعذر توليد ملف PDF.', {
            statusCode: 500,
            code: 'PDF_GENERATION_FAILED',
            cause: error
        });
    } finally {
        if (page) {
            try {
                await page.close();
            } catch (error) {
                // تجاهل أخطاء إغلاق الصفحة
            }
        }
    }
}

async function shutdownDocumentExport() {
    if (!browserPromise) {
        return;
    }

    const current = browserPromise;
    browserPromise = null;

    try {
        const browser = await current;
        await browser.close();
    } catch (error) {
        // تجاهل أخطاء الإغلاق
    }
}

module.exports = {
    DocumentExportError,
    buildTranscriptDocx,
    buildTranscriptPdf,
    buildPdfHtml,
    buildParagraphs,
    normalizeTranscript,
    formatDate,
    shutdownDocumentExport,
    FONT_FAMILY,
    BODY_SIZE,
    HEADING_SIZE
};
