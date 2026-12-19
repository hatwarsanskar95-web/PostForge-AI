import { GoogleGenAI } from '@google/genai';
import { AI_CONFIG } from './config';

export class AIServiceError extends Error {
  statusCode: number;
  code: string;

  constructor(message: string, statusCode = 500, code = 'AI_ERROR') {
    super(message);
    this.name = 'AIServiceError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

let aiClient: GoogleGenAI | null = null;

function getAiClient() {
  if (!aiClient) {
    if (!AI_CONFIG.GOOGLE_API_KEY) {
      throw new AIServiceError(
        'AI service is not configured. Missing GOOGLE_API_KEY.',
        401,
        'MISSING_API_KEY'
      );
    }
    aiClient = new GoogleGenAI({ apiKey: AI_CONFIG.GOOGLE_API_KEY });
  }
  return aiClient;
}

export type AIFeature = 
  | 'post-generator' 
  | 'content-improver'
  | 'achievement-generator'
  | 'case-study-forge'
  | 'resume-master-post'
  | 'resume-to-posts'
  | 'resume-analyzer'
  | 'image-to-post';

function getModelForFeature(feature: AIFeature) {
  const fallback = AI_CONFIG.ACTIVE_MODEL || 'gemini-3.8-flash';
  switch (feature) {
    case 'post-generator': return AI_CONFIG.POST_GENERATOR_MODEL || fallback;
    case 'content-improver': return AI_CONFIG.CONTENT_IMPROVER_MODEL || fallback;
    case 'achievement-generator': return AI_CONFIG.ACHIEVEMENT_MODEL || fallback;
    case 'case-study-forge': return AI_CONFIG.CASE_STUDY_MODEL || fallback;
    case 'resume-master-post':
    case 'resume-to-posts':
    case 'resume-analyzer':
      return AI_CONFIG.RESUME_MODEL || fallback;
    case 'image-to-post': return AI_CONFIG.IMAGE_MODEL || fallback;
    default: return fallback;
  }
}

const GENERATION_TIMEOUT_MS = 45_000;

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractStatusCode(error: any): number | undefined {
  const direct = error?.status ?? error?.statusCode ?? error?.response?.status;
  if (typeof direct === 'number') return direct;

  const msg = String(error?.message || '');
  const jsonMatch = msg.match(/"code"\s*:\s*(\d{3})/);
  if (jsonMatch) return Number(jsonMatch[1]);

  const prefixMatch = msg.match(/^(\d{3})\b/);
  if (prefixMatch) return Number(prefixMatch[1]);

  return undefined;
}

function classifyProviderError(error: any, hasMedia: boolean) {
  if (error instanceof AIServiceError) {
    return {
      statusCode: error.statusCode,
      code: error.code,
      message: error.message,
      retryable: error.statusCode === 429 || error.statusCode === 503 || error.statusCode === 504,
      allowFallback: error.statusCode !== 401 && error.statusCode !== 403 && error.statusCode !== 400,
    };
  }

  const status = extractStatusCode(error);
  const rawMsg = String(error?.message || '');
  const lowerMsg = rawMsg.toLowerCase();

  if (status === 401 || status === 403 || lowerMsg.includes('api key') || lowerMsg.includes('permission_denied') || lowerMsg.includes('unauthenticated')) {
    return {
      statusCode: status === 403 ? 403 : 401,
      code: 'AUTH_ERROR',
      message: 'AI service authentication failed. Please check the API configuration.',
      retryable: false,
      allowFallback: false,
    };
  }

  if (status === 400 || lowerMsg.includes('invalid_argument') || lowerMsg.includes('unsupported mime')) {
    return {
      statusCode: 400,
      code: 'INVALID_REQUEST',
      message: hasMedia
        ? 'The uploaded image could not be processed by the AI model. Please try a different PNG, JPG, or WEBP image.'
        : 'Invalid request parameters sent to the AI service.',
      retryable: false,
      allowFallback: false,
    };
  }

  if (status === 429 || lowerMsg.includes('resource_exhausted') || lowerMsg.includes('quota') || lowerMsg.includes('rate limit')) {
    return {
      statusCode: 429,
      code: 'RATE_LIMITED',
      message: 'AI rate limit reached. Please wait a few moments and try again.',
      retryable: true,
      allowFallback: true,
    };
  }

  if (status === 504 || lowerMsg.includes('timeout') || lowerMsg.includes('timed out') || lowerMsg.includes('aborted')) {
    return {
      statusCode: 504,
      code: 'TIMEOUT',
      message: 'The AI service timed out while processing your request. Please try again.',
      retryable: true,
      allowFallback: true,
    };
  }

  if (
    status === 500 ||
    status === 502 ||
    status === 503 ||
    lowerMsg.includes('unavailable') ||
    lowerMsg.includes('high demand') ||
    lowerMsg.includes('fetch failed') ||
    lowerMsg.includes('econnreset') ||
    lowerMsg.includes('etimedout') ||
    lowerMsg.includes('network')
  ) {
    return {
      statusCode: status === 502 ? 502 : 503,
      code: 'PROVIDER_UNAVAILABLE',
      message: 'AI service is temporarily unavailable. Please try again in a few moments.',
      retryable: true,
      allowFallback: true,
    };
  }

  return {
    statusCode: 502,
    code: 'PROVIDER_ERROR',
    message: 'AI service encountered an unexpected error. Please try again.',
    retryable: false,
    allowFallback: true,
  };
}

/**
 * Executes the AI generation request using Google AI Studio.
 */
async function executeGeneration(
  model: string,
  prompt: string,
  systemInstruction?: string,
  base64Media?: string,
  feature?: string
) {
  const contents: any[] = [];
  
  if (base64Media) {
    let data = base64Media;
    let mimeType = 'image/jpeg';
    
    // Parse Data URI if present
    if (base64Media.startsWith('data:')) {
      const parts = base64Media.split(',');
      if (parts.length === 2) {
        mimeType = parts[0].replace('data:', '').replace(';base64', '').trim().toLowerCase();
        data = parts[1];
      }
    }

    if (mimeType === 'image/jpg') {
      mimeType = 'image/jpeg';
    }
    
    contents.push({
      inlineData: {
        data: data,
        mimeType: mimeType
      }
    });
  }
  
  contents.push(prompt);

  const startTime = Date.now();
  console.log('\n==================================================');
  console.log('[AI GENERATION REQUEST]');
  console.log(`Provider: ${AI_CONFIG.PROVIDER}`);
  console.log(`Model: ${model}`);
  console.log(`Endpoint: Google AI Studio`);
  console.log(`Feature: ${feature}`);
  console.log(`Request Time: ${new Date(startTime).toISOString()}`);
  console.log('==================================================\n');

  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  try {
    const config: any = {};
    if (systemInstruction) {
      config.systemInstruction = systemInstruction;
    }

    const generationPromise = getAiClient().models.generateContent({
      model: model,
      contents: contents,
      config: config
    });

    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutId = setTimeout(() => {
        reject(new AIServiceError('AI request timed out.', 504, 'TIMEOUT'));
      }, GENERATION_TIMEOUT_MS);
    });

    const response = await Promise.race([generationPromise, timeoutPromise]);

    const endTime = Date.now();
    console.log('\n==================================================');
    console.log('[AI GENERATION RESPONSE]');
    console.log(`Status: 200 OK`);
    console.log(`Response Time: ${endTime - startTime}ms`);
    console.log(`Errors: None`);
    console.log('==================================================\n');

    const text = response?.text || '';
    if (!text.trim()) {
      throw new AIServiceError('AI returned an empty response. Please try again.', 502, 'EMPTY_RESPONSE');
    }

    return text;

  } catch (error: any) {
    const endTime = Date.now();
    console.error('\n==================================================');
    console.error('[AI GENERATION FAILED]');
    console.error(`Status: Error`);
    console.error(`Response Time: ${endTime - startTime}ms`);
    console.error(`Errors: ${error.message || JSON.stringify(error)}`);
    console.error('==================================================\n');
    throw error;
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

export async function generateAIContent(
  feature: AIFeature,
  prompt: string,
  systemInstruction?: string,
  base64Media?: string,
) {
  const primaryModel = getModelForFeature(feature);
  const hasMedia = Boolean(base64Media);

  // List of current non-deprecated models in priority order
  const candidateModels = Array.from(new Set([
    primaryModel,
    'gemini-3.8-flash',
    'gemini-3.7-flash',
    'gemini-3.6-flash',
    'gemini-3.5-flash',
    'gemini-3.5-flash-lite',
    'gemini-flash-latest',
    'gemini-flash-lite-latest'
  ])).filter(Boolean);

  let lastClassified = {
    statusCode: 503,
    code: 'PROVIDER_UNAVAILABLE',
    message: 'AI service is temporarily unavailable. Please try again in a few moments.',
  };

  for (let i = 0; i < candidateModels.length; i++) {
    const model = candidateModels[i];
    const maxAttempts = i === 0 ? 3 : 1;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        return await executeGeneration(model, prompt, systemInstruction, base64Media, feature);
      } catch (error: any) {
        const classified = classifyProviderError(error, hasMedia);
        lastClassified = classified;

        createErrorResponse(error, model);

        if (!classified.allowFallback) {
          throw new AIServiceError(classified.message, classified.statusCode, classified.code);
        }

        if (classified.retryable && attempt < maxAttempts) {
          const baseDelay = classified.statusCode === 429 ? 1000 * Math.pow(2, attempt - 1) : 600 * attempt;
          const jitter = Math.floor(Math.random() * 250);
          console.warn(`[AI CLIENT] Model (${model}) transient error (${classified.statusCode}) on attempt ${attempt}/${maxAttempts} for ${feature}. Retrying in ${baseDelay + jitter}ms...`);
          await sleep(baseDelay + jitter);
          continue;
        }

        console.warn(`[AI CLIENT] Model (${model}) failed for ${feature} (${classified.code}). Trying next available fallback model...`);
        break;
      }
    }
  }

  throw new AIServiceError(lastClassified.message, lastClassified.statusCode, lastClassified.code);
}

function createErrorResponse(error: any, model: string) {
  const status = error.status || error.response?.status || 'N/A';
  const providerError = error.message || 'Unknown error';
  
  let rawResponse = 'N/A';
  try {
    if (error.error) {
      rawResponse = typeof error.error === 'string' ? error.error : JSON.stringify(error.error);
    } else if (error.response?.data) {
      rawResponse = JSON.stringify(error.response.data);
    }
  } catch (e) {
    rawResponse = 'Could not parse response';
  }

  const detailedError = `AI Request Failed:
- HTTP Status: ${status}
- Provider Error: ${providerError}
- Model Used: ${model}
- Raw Response: ${rawResponse}`;

  console.error(detailedError);
}
