import 'dotenv/config';
import express from 'express';
import fs from 'fs';
import path from 'path';
import multer from 'multer';
import { GoogleGenAI } from '@google/genai';
import { z } from 'zod';
import {
  SVIMS_PROFILE,
  SVIMS_TIMELINE,
  SVIMS_ALL_DEPARTMENTS,
  SVIMS_DOCTORS_DIRECTORY,
  SVIMS_COLLEGES,
  SVIMS_SCHEMES,
} from './src/lib/svimsInfo.ts';

function buildSvimsKnowledgeBase(): string {
  const deptLines = SVIMS_ALL_DEPARTMENTS.map(
    (d) => `- ${d.name} [${d.category}]: ${d.focus} | Services: ${d.services.join(', ')} | Facilities: ${d.facilities.join(', ')} | OPD: ${d.opdSchedule} | Lead: ${d.leadFaculty}`
  ).join('\n');

  const doctorLines = SVIMS_DOCTORS_DIRECTORY.map(
    (doc) => `- ${doc.name} — ${doc.department} (${doc.designation}): ${doc.focus}`
  ).join('\n');

  const timelineLines = SVIMS_TIMELINE.map((t) => `- ${t.year}: ${t.title} — ${t.description}`).join('\n');
  const collegeLines = SVIMS_COLLEGES.map((c) => `- ${c.name} (${c.established}): ${c.programs}`).join('\n');
  const schemeLines = SVIMS_SCHEMES.map((s) => `- ${s.name} [${s.sponsor}]: ${s.coverage} (Eligibility: ${s.eligibility})`).join('\n');

  return `SVIMS HOSPITAL VERIFIED OVERVIEW:
Name: ${SVIMS_PROFILE.fullName} (${SVIMS_PROFILE.shortName})
Founded by: ${SVIMS_PROFILE.founderBody}
Address: ${SVIMS_PROFILE.address}
Official Website: ${SVIMS_PROFILE.officialWebsite}
Official Emails: ${SVIMS_PROFILE.emails.join(', ')}
24x7 Emergency / Casualty: ${SVIMS_PROFILE.contacts.emergency.join(' / ')}
Main Hospital Exchange: ${SVIMS_PROFILE.contacts.exchange.join(' / ')}
Enquiry Desk: ${SVIMS_PROFILE.contacts.enquiryExt}
OPD Extensions: ${SVIMS_PROFILE.contacts.opdExt}
RMO Patient Queries: ${SVIMS_PROFILE.contacts.rmo}
OPD Schedule: ${SVIMS_PROFILE.opd.days}. ${SVIMS_PROFILE.opd.registrationHours}.
Repeat Registration Tip: ${SVIMS_PROFILE.opd.repeatSmsNote}
Scale: 900+ beds, 42 departments (clinical, super-specialty, diagnostic, academic), 24x7 emergency, trauma, ICU, blood bank, and pharmacy.

HISTORY:
${timelineLines}

CONSTITUENT COLLEGES:
${collegeLines}

WELFARE & HEALTHCARE SCHEMES:
${schemeLines}

ALL ${SVIMS_ALL_DEPARTMENTS.length} DEPARTMENTS (with procedures, facilities, OPD & lead faculty):
${deptLines}

ALL ${SVIMS_DOCTORS_DIRECTORY.length} PUBLICLY LISTED DOCTORS, HODs & SPECIALISTS:
${doctorLines}
(Note: Designations and daily OPD duty rosters can change due to promotions/transfers; advise users to confirm current schedules at svimstpt.ap.nic.in or 0877-2287777.)`;
}

const SVIMS_KNOWLEDGE_BASE = buildSvimsKnowledgeBase();

async function withRetry<T>(fn: () => Promise<T>, maxAttempts = 3): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err: unknown) {
      lastError = err;
      const msg = err instanceof Error ? err.message : '';
      const isTransient =
        msg.includes('503') ||
        msg.includes('502') ||
        msg.includes('504') ||
        msg.includes('500') ||
        msg.includes('ECONNRESET') ||
        msg.includes('ETIMEDOUT') ||
        msg.includes('fetch failed') ||
        msg.includes('overloaded') ||
        msg.includes('temporarily');
      if (!isTransient || attempt === maxAttempts) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, attempt === 1 ? 500 : 1200));
    }
  }
  throw lastError;
}

function extractInteractionText(interaction: unknown): string {
  if (!interaction || typeof interaction !== 'object') return '';
  const obj = interaction as {
    output_text?: string;
    steps?: Array<{
      type?: string;
      content?: Array<{ type?: string; text?: string }>;
      text?: string;
    }>;
  };
  if (typeof obj.output_text === 'string' && obj.output_text.trim()) {
    return obj.output_text.trim();
  }
  if (Array.isArray(obj.steps)) {
    const parts: string[] = [];
    for (const step of obj.steps) {
      if (step?.type === 'model_output' || step?.type === 'assistant_output') {
        if (typeof step.text === 'string' && step.text.trim()) {
          parts.push(step.text.trim());
        }
        if (Array.isArray(step.content)) {
          for (const block of step.content) {
            if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
              parts.push(block.text.trim());
            }
          }
        }
      }
    }
    if (parts.length) return parts.join('\n').trim();
  }
  return '';
}

function stripMarkdownForSpeech(raw: string): string {
  return raw
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/#{1,6}\s*/g, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/^\s*[-*•]\s+/gm, '')
    .replace(/^\s*---+\s*$/gm, ' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

const app = express();
app.use(express.json({ limit: '4mb' }));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const allowed = new Set([
      'application/pdf',
      'text/plain',
      'text/csv',
      'image/jpeg',
      'image/png',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/octet-stream',
    ]);
    const ext = path.extname(file.originalname).toLowerCase();
    const allowedExt = new Set(['.pdf', '.txt', '.csv', '.jpg', '.jpeg', '.png', '.docx']);
    if (allowed.has(file.mimetype) || allowedExt.has(ext)) {
      cb(null, true);
    } else {
      cb(new Error('Unsupported file type. Allowed: PDF, DOCX, TXT, CSV, JPG, PNG.'));
    }
  },
});

const audioUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 12 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const baseMime = (file.mimetype || '').split(';')[0].trim().toLowerCase();
    const allowedAudio = new Set([
      'audio/webm',
      'video/webm',
      'audio/mp4',
      'audio/m4a',
      'audio/x-m4a',
      'audio/mpeg',
      'audio/mp3',
      'audio/wav',
      'audio/x-wav',
      'audio/wave',
      'audio/ogg',
      'audio/aac',
      'audio/flac',
      'application/octet-stream',
    ]);
    const ext = path.extname(file.originalname || '').toLowerCase();
    const allowedExt = new Set(['.webm', '.mp4', '.m4a', '.mp3', '.mpeg', '.wav', '.ogg', '.aac', '.flac']);
    if (baseMime.startsWith('audio/') || allowedAudio.has(baseMime) || allowedExt.has(ext)) {
      cb(null, true);
    } else {
      cb(new Error('Unsupported audio format. Allowed: WEBM, WAV, MP3, MP4, M4A, OGG, AAC.'));
    }
  },
});

const LANGUAGE_LABELS: Record<string, string> = {
  en: 'English',
  te: 'Telugu (తెలుగు)',
  hi: 'Hindi (हिन्दी)',
  ta: 'Tamil (தமிழ்)',
  kn: 'Kannada (ಕನ್ನಡ)',
  ml: 'Malayalam (മലയാളം)',
};

const LANGUAGE_BCP47: Record<string, string> = {
  en: 'en-IN',
  te: 'te-IN',
  hi: 'hi-IN',
  ta: 'ta-IN',
  kn: 'kn-IN',
  ml: 'ml-IN',
};

let cachedAiKey: string | undefined;
let cachedAiClient: GoogleGenAI | null = null;
let cachedAudioClient: GoogleGenAI | null = null;

function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not configured in the server environment.');
  }
  if (!cachedAiClient || cachedAiKey !== apiKey) {
    cachedAiKey = apiKey;
    cachedAiClient = new GoogleGenAI({
      apiKey,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });
    cachedAudioClient = new GoogleGenAI({
      apiKey,
      apiVersion: 'v1beta',
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });
  }
  return cachedAiClient;
}

function getAudioGeminiClient(): GoogleGenAI {
  getGeminiClient();
  return cachedAudioClient!;
}

function normalizeAudioMimeType(file: Express.Multer.File): string {
  const baseMime = (file.mimetype || '').split(';')[0].trim().toLowerCase();
  const ext = path.extname(file.originalname || '').toLowerCase();
  if (baseMime === 'audio/x-wav' || baseMime === 'audio/wave' || ext === '.wav') return 'audio/wav';
  if (baseMime === 'audio/webm' || baseMime === 'video/webm' || ext === '.webm') return 'audio/webm';
  if (baseMime === 'audio/mp4' || baseMime === 'audio/m4a' || baseMime === 'audio/x-m4a' || ext === '.m4a' || ext === '.mp4') return 'audio/mp4';
  if (baseMime === 'audio/mpeg' || baseMime === 'audio/mp3' || ext === '.mp3') return 'audio/mp3';
  if (baseMime === 'audio/ogg' || ext === '.ogg') return 'audio/ogg';
  if (baseMime === 'audio/aac' || ext === '.aac') return 'audio/aac';
  if (baseMime === 'audio/flac' || ext === '.flac') return 'audio/flac';
  return baseMime.startsWith('audio/') ? baseMime : 'audio/webm';
}

function getSafeMimeType(file: Express.Multer.File): string {
  const ext = path.extname(file.originalname).toLowerCase();
  if (ext === '.pdf') return 'application/pdf';
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.csv') return 'text/csv';
  if (ext === '.txt') return 'text/plain';
  if (ext === '.docx') return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  return file.mimetype || 'text/plain';
}

const chatHistoryItemSchema = z.object({
  role: z.enum(['user', 'assistant']),
  content: z.string().max(8000),
});

app.get('/api/health', (_req, res) => {
  const configured = Boolean(process.env.GEMINI_API_KEY);
  res.json({
    status: 'ok',
    aiConfigured: configured,
    voiceReady: configured,
  });
});

app.post('/api/ai/transcribe', audioUpload.single('audio'), async (req, res) => {
  try {
    if (!req.file || !req.file.buffer || req.file.buffer.length < 300) {
      res.status(400).json({ error: 'No clear audio was captured. Please hold/speak clearly and try again.' });
      return;
    }

    const language = typeof req.body?.language === 'string' && LANGUAGE_LABELS[req.body.language] ? req.body.language : 'en';
    const langName = LANGUAGE_LABELS[language];
    const mimeType = normalizeAudioMimeType(req.file);
    const base64Audio = req.file.buffer.toString('base64');

    const audioAi = getAudioGeminiClient();

    const interaction = await withRetry(() =>
      audioAi.interactions.create({
        model: 'gemini-3.5-transcribe',
        input: [
          {
            type: 'audio',
            data: base64Audio,
            mime_type: mimeType,
          },
          {
            type: 'text',
            text: `Transcribe the spoken words accurately in the exact language spoken (preferred language hint: ${langName}, may mix English and Telugu/Tenglish or Indian medical terms like SVIMS, OPD, HOD, Aarogyasri, Tirupati). Output ONLY the clean transcript text with proper punctuation, no extra commentary or labels. If there is no intelligible speech, output an empty string.`,
          },
        ] as unknown as string,
        store: false,
      })
    );

    const transcript = extractInteractionText(interaction)
      .replace(/^["'`]+|["'`]+$/g, '')
      .trim();

    if (!transcript) {
      res.status(422).json({ error: 'Could not hear clear speech. Please speak closer to the microphone and try again.' });
      return;
    }

    res.json({ transcript, mimeType, language });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Voice transcription failed.';
    if (message.includes('GEMINI_API_KEY')) {
      res.status(503).json({
        error: 'Gemini AI key is not configured. Check Settings > Secrets to enable voice transcription.',
      });
      return;
    }
    if (message.includes('429') || message.includes('RESOURCE_EXHAUSTED')) {
      res.status(429).json({ error: 'Voice quota reached temporarily. Please wait a moment and try again.' });
      return;
    }
    if (message.includes('403') || message.includes('API_KEY_INVALID')) {
      res.status(403).json({ error: 'Please check your API key in the Settings > Secrets panel.' });
      return;
    }
    console.error('Audio transcribe error:', message);
    res.status(500).json({ error: `Voice transcription error: ${message}` });
  }
});

app.post('/api/ai/tts', async (req, res) => {
  try {
    const rawText = typeof req.body?.text === 'string' ? req.body.text : '';
    const language = typeof req.body?.language === 'string' && LANGUAGE_BCP47[req.body.language] ? req.body.language : 'en';
    const cleaned = stripMarkdownForSpeech(rawText);

    if (!cleaned) {
      res.status(400).json({ error: 'No text provided to read aloud.' });
      return;
    }

    let speakText = cleaned;
    if (speakText.length > 1400) {
      const cut = speakText.slice(0, 1400);
      const lastStop = Math.max(cut.lastIndexOf('.'), cut.lastIndexOf('?'), cut.lastIndexOf('!'), cut.lastIndexOf('।'));
      speakText = lastStop > 400 ? cut.slice(0, lastStop + 1) : cut;
    }

    const audioAi = getAudioGeminiClient();
    const bcp47 = LANGUAGE_BCP47[language] || 'en-IN';

    const interaction = await withRetry(() =>
      audioAi.interactions.create({
        model: 'gemini-3.8-flash-lite-tts',
        input: [
          {
            type: 'text',
            text: speakText,
            annotations: [
              {
                type: 'speech_metadata',
                style: 'Warm, clear, calm healthcare assistant voice',
              },
            ],
          },
        ] as unknown as string,
        response_format: { type: 'audio' },
        generation_config: {
          speech_config: [
            {
              language: bcp47,
              voice: 'Kore',
            },
          ],
        },
        store: false,
      })
    );

    const audio = interaction.output_audio;
    if (!audio?.data) {
      res.status(502).json({ error: 'No speech audio returned by the model.' });
      return;
    }

    res.json({
      audioBase64: audio.data,
      mimeType: audio.mime_type || 'audio/wav',
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Speech synthesis failed.';
    if (message.includes('GEMINI_API_KEY')) {
      res.status(503).json({ error: 'Gemini AI key is not configured.' });
      return;
    }
    if (message.includes('429') || message.includes('RESOURCE_EXHAUSTED')) {
      res.status(429).json({ error: 'Voice playback quota reached temporarily.' });
      return;
    }
    console.error('TTS error:', message);
    res.status(500).json({ error: message });
  }
});

app.post('/api/ai/chat', upload.single('file'), async (req, res) => {
  try {
    const rawMessage = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
    const language = typeof req.body?.language === 'string' && LANGUAGE_LABELS[req.body.language] ? req.body.language : 'en';
    const role = typeof req.body?.role === 'string' ? req.body.role.slice(0, 40) : 'hospital_admin';
    const contextSummary = typeof req.body?.contextSummary === 'string' ? req.body.contextSummary.slice(0, 14000) : '';
    const dataSource = typeof req.body?.dataSource === 'string' ? req.body.dataSource.slice(0, 60) : 'demonstration';

    let history: Array<{ role: 'user' | 'assistant'; content: string }> = [];
    if (typeof req.body?.history === 'string' && req.body.history.trim()) {
      try {
        const parsed = JSON.parse(req.body.history);
        const validated = z.array(chatHistoryItemSchema).max(20).safeParse(parsed);
        if (validated.success) {
          history = validated.data;
        }
      } catch {
        history = [];
      }
    } else if (Array.isArray(req.body?.history)) {
      const validated = z.array(chatHistoryItemSchema).max(20).safeParse(req.body.history);
      if (validated.success) {
        history = validated.data;
      }
    }

    if (!rawMessage && !req.file) {
      res.status(400).json({ error: 'Please enter a message, use the microphone, or upload a document.' });
      return;
    }

    const ai = getGeminiClient();
    const langName = LANGUAGE_LABELS[language];

    const systemInstruction = `You are the MEDADMIN · SVIMS HOSPITAL AI ASSISTANT — a helpful, intelligent, accurate, and friendly assistant for SVIMS Hospital (Sri Venkateswara Institute of Medical Sciences, Tirupati) and its users.

OPERATING & HELPFULNESS RULES:
1. Answer Every Request Helpfully: Never turn away a legitimate user request. Give clear, practical, structured responses to ALL questions — including:
   - SVIMS Hospital information (all 42 departments, 37 listed doctors/HODs, emergency contacts, OPD timings, constituent colleges, Aarogyasri/TTD schemes).
   - Hospital administration & dashboard queries (patients, appointments, billing, pharmacy, labs, beds, staff).
   - Document summaries & analysis (PDF, DOCX, TXT, CSV, JPG, PNG).
   - General health & wellness awareness (preventive care, explaining medical terms, what to prepare for an OPD visit, warning signs).
   - Drafting letters/emails, translations (English ↔ Telugu ↔ Hindi ↔ Tamil ↔ Kannada ↔ Malayalam), calculations, summaries, technology, education, and general questions.
2. Smart Language Handling: Preferred UI language is ${langName}. If the user writes or speaks in Telugu script (తెలుగు) or Romanized Telugu (Tenglish, e.g. "svims lo cardiology hod evaru", "cheppu", "kavala", "ela"), respond naturally and warmly in ${language === 'te' ? 'Telugu (తెలుగు)' : 'Telugu (తెలుగు) when they wrote Telugu script, or clear Tenglish/English matching their style'}. If they ask in Hindi/Tamil/Kannada/Malayalam, reply naturally in that language. Keep phone numbers, doctor names, and department names easy to read. Format replies cleanly with short headings and bullet points.
3. Hospital Facts: Always answer SVIMS questions accurately from the verified knowledge base below—never claim you lack SVIMS info when it is listed below! Briefly remind users that live daily OPD duty rosters can be confirmed at svimstpt.ap.nic.in or 0877-2287777.
4. Safe & Helpful Health Guidance: Never make a definitive personal diagnosis or prescribe specific medication dosages. When users ask about symptoms (e.g., fever, chest pain, cough, sugar, BP), DO STILL BE HELPFUL: explain common possibilities/general care tips, red-flag warning signs, which SVIMS department to consult, and 24×7 Emergency numbers (0877-2286388 / 0877-2288888) for urgent symptoms.
5. Workspace Privacy & Role Scope: Active user role is "${role}". For workspace records (patients, appointments, billing, labs, stock), only cite items inside the Authorized Workspace Context below — never invent patient records.
6. Data Transparency: Current workspace data source is "${dataSource}". Briefly note when quoting demonstration preview data vs live records.
7. Action Confirmation: Never falsely claim to have changed or saved database records. Guide the user smoothly to the right module (e.g. Patient Registration, Appointments, Pharmacy, Laboratory, Billing).
8. Document Handling: When a file is attached, summarize key administrative details clearly and flag fields requiring human verification before saving.

${SVIMS_KNOWLEDGE_BASE}

AUTHORIZED WORKSPACE CONTEXT:
${contextSummary || 'No active workspace snapshot supplied.'}`;

    const contentBlocks: Array<Record<string, string>> = [];

    if (req.file) {
      const mime = getSafeMimeType(req.file);
      if (mime === 'text/plain' || mime === 'text/csv') {
        const textPreview = req.file.buffer.toString('utf8').slice(0, 24000);
        contentBlocks.push({
          type: 'text',
          text: `Attached file "${req.file.originalname}" (${mime}):\n\n${textPreview}`,
        });
      } else if (mime === 'application/pdf') {
        contentBlocks.push({
          type: 'document',
          mime_type: 'application/pdf',
          data: req.file.buffer.toString('base64'),
        });
      } else if (mime === 'image/jpeg' || mime === 'image/png') {
        contentBlocks.push({
          type: 'image',
          mime_type: mime,
          data: req.file.buffer.toString('base64'),
        });
      } else if (mime.includes('wordprocessingml')) {
        const readableChunks = req.file.buffer
          .toString('utf8')
          .replace(/<[^>]+>/g, ' ')
          .replace(/[^\x20-\x7E\u0900-\u0D7F\n]/g, ' ')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 8000);
        contentBlocks.push({
          type: 'text',
          text: `Attached DOCX file "${req.file.originalname}". Note: Binary XML preview extracted (verify original document carefully):\n${readableChunks || 'Unable to preview DOCX body cleanly. Please export as PDF or TXT for full extraction.'}`,
        });
      }
    }

    const historyText = history.length
      ? `Recent conversation context:\n${history.map((h) => `${h.role === 'user' ? 'User' : 'Assistant'}: ${h.content}`).join('\n')}\n\n`
      : '';

    contentBlocks.push({
      type: 'text',
      text: `${historyText}User request: ${rawMessage || 'Please summarize the attached administrative document and list key fields requiring verification.'}`,
    });

    const interaction = await withRetry(() =>
      ai.interactions.create({
        model: 'gemini-helium',
        input: contentBlocks as unknown as string,
        system_instruction: systemInstruction,
        generation_config: { thinking_level: 'low' },
        store: false,
      })
    );

    const replyText = extractInteractionText(interaction);
    if (!replyText) {
      res.status(502).json({ error: 'No response text was returned by the AI model. Please retry.' });
      return;
    }

    res.json({
      reply: replyText,
      language,
      attachmentName: req.file?.originalname || null,
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Unable to process AI request.';
    if (message.includes('GEMINI_API_KEY')) {
      res.status(503).json({
        error: 'Gemini AI key is not configured. Check Settings > Secrets to enable live MEDADMIN AI Assistant responses.',
      });
      return;
    }
    if (message.includes('429') || message.includes('RESOURCE_EXHAUSTED')) {
      res.status(429).json({ error: 'AI request quota reached temporarily. Please wait a moment and try again.' });
      return;
    }
    if (message.includes('403') || message.includes('API_KEY_INVALID')) {
      res.status(403).json({ error: 'Please check your API key in the Settings > Secrets panel.' });
      return;
    }
    console.error('AI chat error:', message);
    res.status(500).json({ error: message });
  }
});

app.post('/api/ai/extract-patient', upload.single('file'), async (req, res) => {
  try {
    if (!req.file) {
      res.status(400).json({ error: 'Upload an ID card, intake sheet, or PDF/TXT document first.' });
      return;
    }

    const ai = getGeminiClient();
    const mime = getSafeMimeType(req.file);
    const inputBlocks: Array<Record<string, string>> = [];

    if (mime === 'text/plain' || mime === 'text/csv') {
      inputBlocks.push({
        type: 'text',
        text: req.file.buffer.toString('utf8').slice(0, 16000),
      });
    } else if (mime === 'application/pdf') {
      inputBlocks.push({
        type: 'document',
        mime_type: 'application/pdf',
        data: req.file.buffer.toString('base64'),
      });
    } else if (mime === 'image/jpeg' || mime === 'image/png') {
      inputBlocks.push({
        type: 'image',
        mime_type: mime,
        data: req.file.buffer.toString('base64'),
      });
    } else {
      res.status(400).json({ error: 'Please upload a PDF, JPG, PNG, TXT, or CSV file for patient field extraction.' });
      return;
    }

    inputBlocks.push({
      type: 'text',
      text: 'Extract any visible administrative patient registration fields from this document. Leave missing fields as empty strings. Do not invent values.',
    });

    const interaction = await ai.interactions.create({
      model: 'gemini-helium',
      input: inputBlocks as unknown as string,
      system_instruction: 'Extract only clearly visible administrative demographics. Never fabricate missing information. User verification is mandatory before saving.',
      store: false,
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: {
          type: 'object',
          properties: {
            fullName: { type: 'string' },
            dob: { type: 'string' },
            gender: { type: 'string', enum: ['Female', 'Male', 'Other', ''] },
            phone: { type: 'string' },
            email: { type: 'string' },
            bloodGroup: { type: 'string' },
            address: { type: 'string' },
            emergencyContact: { type: 'string' },
            notes: { type: 'string' },
          },
          required: ['fullName', 'dob', 'gender', 'phone', 'email', 'bloodGroup', 'address', 'emergencyContact', 'notes'],
        },
      },
    });

    const rawJson = interaction.output_text?.trim() || '{}';
    const parsed = JSON.parse(rawJson);
    res.json({ extracted: parsed, fileName: req.file.originalname });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Document extraction failed.';
    if (message.includes('GEMINI_API_KEY')) {
      res.status(503).json({
        error: 'Gemini AI key is not configured. Check Settings > Secrets to enable document extraction.',
      });
      return;
    }
    console.error('Extract patient error:', message);
    res.status(500).json({ error: message });
  }
});

// Error handler for multer upload limits
app.use((err: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (err instanceof multer.MulterError) {
    const friendly =
      err.code === 'LIMIT_FILE_SIZE'
        ? 'Uploaded file or audio clip is too large. Please keep documents under 8 MB and voice clips under 12 MB.'
        : err.message;
    res.status(400).json({ error: friendly });
    return;
  }
  if (
    err instanceof Error &&
    (err.message.startsWith('Unsupported file type') || err.message.startsWith('Unsupported audio format'))
  ) {
    res.status(400).json({ error: err.message });
    return;
  }
  next(err);
});

async function startServer() {
  const isProd = process.env.NODE_ENV === 'production';
  const port = Number(process.env.PORT) || 3000;

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      const indexHtml = path.resolve(distDir, 'index.html');
      if (fs.existsSync(indexHtml)) {
        res.sendFile(indexHtml);
      } else {
        res.status(404).send('Build output not found. Run npm run build first.');
      }
    });
  }

  app.listen(port, '0.0.0.0', () => {
    console.log(`MEDADMIN AI server running on http://0.0.0.0:${port}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
