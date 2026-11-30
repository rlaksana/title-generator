import { Notice, requestUrl } from 'obsidian';
import { sanitizeFilename, truncateTitle } from './utils';

/**
 * Generate a UUID for sentinel boundaries. Uses crypto.randomUUID when
 * available (modern browsers + Node 19+), falls back to a Math.random
 * based implementation for older targets. Sentinel collision is theoretically
 * possible with Math.random fallback but practically negligible for the
 * single-call-per-process usage here.
 */
function generateUuid(): string {
  if (
    typeof globalThis !== 'undefined' &&
    typeof (globalThis as any).crypto?.randomUUID === 'function'
  ) {
    return (globalThis as any).crypto.randomUUID();
  }
  // Fallback: 32 hex chars, RFC4122-ish but not strictly compliant.
  // Sentinel parsing only needs uniqueness within one call, not global uniqueness.
  return 'xxxxxxxxxxxx4xxxyxxxxxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}
import type {
  TitleGeneratorSettings,
  AIProviderStrategy,
  ApiRequestConfig,
  OpenAIResponse,
  AnthropicResponse,
  GoogleResponse,
} from './types';
import {
  buildEffortPayload,
  resolveThinkingType,
  getCachedCapabilities,
} from './effortService';

/**
 * Normalize a custom Anthropic base URL: trim whitespace, strip trailing slashes.
 * Returns empty string if the input is falsy or invalid (non-http scheme).
 */
export function normalizeCustomUrl(url: string): string {
  if (!url) return '';
  const trimmed = url.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (!['http:', 'https:'].includes(parsed.protocol)) return '';
    return parsed.origin; // strips path, query, hash, and trailing slash
  } catch {
    return '';
  }
}

/**
 * OpenAI Strategy Implementation
 */
class OpenAIStrategy implements AIProviderStrategy {
  buildRequest(
    prompt: string,
    content: string,
    settings: TitleGeneratorSettings
  ): ApiRequestConfig {
    const fullPrompt = `${prompt}\n\n${content}`.trim();
    const model = settings.openAiModel;

    // Detection for reasoning models (o1/o3/o4-series, gpt-5+)
    const isReasoningModel =
      /^o\d/.test(model) || model.includes('gpt-5') || model.includes('gpt-6');

    const body: any = {
      model: model,
      messages: [{ role: 'user', content: fullPrompt }],
    };

    if (isReasoningModel) {
      // Reasoning models reject `max_tokens`; they use
      // `max_completion_tokens` instead.
      body.max_completion_tokens = settings.maxOutputTokens;
    } else {
      body.max_tokens = settings.maxOutputTokens;
      body.temperature = settings.temperature;
    }

    Object.assign(
      body,
      buildEffortPayload(
        'openai',
        model,
        settings,
        settings.cachedModels.openai
      )
    );

    return {
      url: 'https://api.openai.com/v1/chat/completions',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${settings.openAiApiKey}`,
      },
      body: JSON.stringify(body),
    };
  }

  parseResponse(response: OpenAIResponse): string {
    return response.choices[0]?.message?.content?.trim() ?? '';
  }
}

/**
 * Anthropic Strategy Implementation
 */
class AnthropicStrategy implements AIProviderStrategy {
  buildRequest(
    prompt: string,
    content: string,
    settings: TitleGeneratorSettings
  ): ApiRequestConfig {
    const fullPrompt = `${prompt}\n\n${content}`.trim();
    const model = settings.anthropicModel;

    const body: any = {
      model: model,
      messages: [{ role: 'user', content: fullPrompt }],
      max_tokens: settings.maxOutputTokens,
    };

    if (settings.anthropicThinkingEnabled) {
      const thinkingType = resolveThinkingType(
        model,
        settings.cachedModels.anthropic
      );

      if (thinkingType === 'adaptive') {
        body.thinking = { type: 'adaptive' };
      } else if (thinkingType === 'enabled') {
        body.thinking = {
          type: 'enabled',
          budget_tokens: settings.anthropicThinkingBudget,
        };
      } else if (thinkingType === 'legacy') {
        // No capability data yet (model list never refreshed): keep the
        // previous model-id heuristic so nothing regresses.
        const isLegacyThinkingModel =
          model.includes('3-7') ||
          model.includes('4-5') ||
          model.includes('4-6') ||
          model.includes('4-7') ||
          model.includes('haiku-4-5');

        if (isLegacyThinkingModel) {
          if (model.includes('4-6') || model.includes('4-7')) {
            body.thinking = { type: 'adaptive' };
          } else {
            body.thinking = {
              type: 'enabled',
              budget_tokens: settings.anthropicThinkingBudget,
            };
          }
        }
      }
    }

    if (body.thinking) {
      body.temperature = 1.0;
    } else {
      body.temperature = settings.temperature;
    }

    Object.assign(
      body,
      buildEffortPayload(
        'anthropic',
        model,
        settings,
        settings.cachedModels.anthropic
      )
    );

    return {
      url: `${normalizeCustomUrl(settings.customAnthropicUrl) || 'https://api.anthropic.com'}/v1/messages`,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': settings.anthropicApiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify(body),
    };
  }

  parseResponse(response: AnthropicResponse): string {
    const textContent = response.content.find((c: any) => c.type === 'text');
    return textContent?.text?.trim() ?? '';
  }
}

/**
 * Google Gemini Strategy Implementation
 */
class GoogleStrategy implements AIProviderStrategy {
  buildRequest(
    prompt: string,
    content: string,
    settings: TitleGeneratorSettings
  ): ApiRequestConfig {
    const fullPrompt = `${prompt}\n\n${content}`.trim();
    const model = settings.googleModel;
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${settings.googleApiKey}`;

    const generationConfig: any = {
      temperature: settings.temperature,
      maxOutputTokens: settings.maxOutputTokens,
    };

    const effortPayload = buildEffortPayload(
      'google',
      model,
      settings,
      settings.cachedModels.google
    );
    if (effortPayload.thinkingConfig) {
      generationConfig.thinkingConfig = effortPayload.thinkingConfig;
    }

    return {
      url: url,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        contents: [{ parts: [{ text: fullPrompt }] }],
        generationConfig,
      }),
    };
  }

  parseResponse(response: GoogleResponse): string {
    if (
      !response.candidates ||
      !response.candidates[0] ||
      !response.candidates[0].content ||
      !response.candidates[0].content.parts
    ) {
      return '';
    }

    const textPart = response.candidates[0].content.parts.find(
      (part: any) => part.text && !part.thought
    );

    return textPart?.text?.trim() ?? '';
  }
}

/**
 * Kimi Strategy Implementation
 * Kimi uses an Anthropic-compatible API endpoint.
 */
class KimiStrategy implements AIProviderStrategy {
  buildRequest(
    prompt: string,
    content: string,
    settings: TitleGeneratorSettings
  ): ApiRequestConfig {
    const fullPrompt = `${prompt}\n\n${content}`.trim();

    const body: any = {
      model: settings.kimiModel,
      messages: [{ role: 'user', content: fullPrompt }],
      max_tokens: settings.maxOutputTokens,
      temperature: settings.temperature,
    };

    Object.assign(
      body,
      buildEffortPayload(
        'kimi',
        settings.kimiModel,
        settings,
        settings.cachedModels.kimi
      )
    );

    return {
      url: 'https://api.kimi.com/coding/v1/messages',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': settings.kimiApiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify(body),
    };
  }

  parseResponse(response: AnthropicResponse): string {
    const textContent = response.content.find((c: any) => c.type === 'text');
    return textContent?.text?.trim() ?? '';
  }
}

/**
 * MiniMax Strategy Implementation
 * MiniMax uses an Anthropic-compatible API endpoint.
 */
class MiniMaxStrategy implements AIProviderStrategy {
  buildRequest(
    prompt: string,
    content: string,
    settings: TitleGeneratorSettings
  ): ApiRequestConfig {
    const fullPrompt = `${prompt}\n\n${content}`.trim();

    const body: any = {
      model: settings.minimaxModel,
      messages: [{ role: 'user', content: fullPrompt }],
      max_tokens: settings.maxOutputTokens,
      temperature: settings.temperature,
    };

    Object.assign(
      body,
      buildEffortPayload(
        'minimax',
        settings.minimaxModel,
        settings,
        settings.cachedModels.minimax
      )
    );

    return {
      url: 'https://api.minimax.io/anthropic/v1/messages',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': settings.minimaxApiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify(body),
    };
  }

  parseResponse(response: AnthropicResponse): string {
    const textContent = response.content.find((c: any) => c.type === 'text');
    return textContent?.text?.trim() ?? '';
  }
}

/**
 * Z.AI GLM Strategy Implementation
 * Z.AI exposes an Anthropic-compatible endpoint for the GLM Coding Plan.
 */
class ZAIStrategy implements AIProviderStrategy {
  buildRequest(
    prompt: string,
    content: string,
    settings: TitleGeneratorSettings
  ): ApiRequestConfig {
    const fullPrompt = `${prompt}\n\n${content}`.trim();

    const body: any = {
      model: settings.zaiModel,
      messages: [{ role: 'user', content: fullPrompt }],
      max_tokens: settings.maxOutputTokens,
      temperature: settings.temperature,
    };

    return {
      url: 'https://api.z.ai/api/anthropic/v1/messages',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': settings.zaiApiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify(body),
    };
  }

  parseResponse(response: AnthropicResponse): string {
    const textContent = response.content.find((c: any) => c.type === 'text');
    return textContent?.text?.trim() ?? '';
  }
}

/**
 * OpenRouter Strategy Implementation
 */
class OpenRouterStrategy implements AIProviderStrategy {
  buildRequest(
    prompt: string,
    content: string,
    settings: TitleGeneratorSettings
  ): ApiRequestConfig {
    const fullPrompt = `${prompt}\n\n${content}`.trim();

    const body: any = {
      model: settings.openRouterModel,
      messages: [{ role: 'user', content: fullPrompt }],
      max_tokens: settings.maxOutputTokens,
      temperature: settings.temperature,
    };

    const effortPayload = buildEffortPayload(
      'openrouter',
      settings.openRouterModel,
      settings,
      settings.cachedModels.openrouter
    );

    if (effortPayload.reasoning) {
      body.reasoning = effortPayload.reasoning;
    } else if (settings.openRouterReasoningEnabled) {
      body.reasoning = { enabled: true };
    } else if (
      // Explicit disable, but only when the models API said reasoning is
      // optional: reasoning-by-default models otherwise spend the whole
      // max_tokens budget on reasoning, while a mandatory-reasoning endpoint
      // answers 400 "cannot be disabled". Unknown capability = send nothing.
      getCachedCapabilities(
        settings.openRouterModel,
        settings.cachedModels.openrouter
      )?.effort?.includes('none')
    ) {
      body.reasoning = { enabled: false };
    }

    return {
      url: 'https://openrouter.ai/api/v1/chat/completions',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${settings.openRouterApiKey}`,
      },
      body: JSON.stringify(body),
    };
  }

  parseResponse(response: OpenAIResponse): string {
    return response.choices[0]?.message?.content?.trim() ?? '';
  }
}

/**
 * LiteLLM Strategy Implementation
 * LiteLLM proxies multiple LLM backends through an OpenAI-compatible API.
 */
class LiteLLMStrategy implements AIProviderStrategy {
  buildRequest(
    prompt: string,
    content: string,
    settings: TitleGeneratorSettings
  ): ApiRequestConfig {
    const fullPrompt = `${prompt}\n\n${content}`.trim();

    // Normalize base URL: trim whitespace and strip trailing slashes
    let baseUrl = settings.litellmBaseUrl.trim();
    if (baseUrl.endsWith('/')) {
      baseUrl = baseUrl.slice(0, -1);
    }

    const body: any = {
      model: settings.litellmModel,
      messages: [{ role: 'user', content: fullPrompt }],
      max_tokens: settings.maxOutputTokens,
      temperature: settings.temperature,
    };

    Object.assign(
      body,
      buildEffortPayload(
        'litellm',
        settings.litellmModel,
        settings,
        settings.cachedModels.litellm
      )
    );

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };

    // Send Authorization header even if key is empty (local servers may ignore it)
    headers['Authorization'] = `Bearer ${settings.litellmApiKey}`;

    return {
      url: `${baseUrl}/v1/chat/completions`,
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    };
  }

  parseResponse(response: OpenAIResponse): string {
    return response.choices[0]?.message?.content?.trim() ?? '';
  }
}

/**
 * A service class to handle all AI-powered title generation logic.
 * It uses the Strategy Pattern to handle different AI providers.
 */
export class AIService {
  private getSettings: () => TitleGeneratorSettings;
  private strategies: Record<string, AIProviderStrategy>;

  constructor(getSettings: () => TitleGeneratorSettings) {
    this.getSettings = getSettings;
    this.strategies = {
      openai: new OpenAIStrategy(),
      anthropic: new AnthropicStrategy(),
      google: new GoogleStrategy(),
      openrouter: new OpenRouterStrategy(),
      kimi: new KimiStrategy(),
      litellm: new LiteLLMStrategy(),
      minimax: new MiniMaxStrategy(),
      zai: new ZAIStrategy(),
    };
  }

  public async generateTitle(noteContent: string): Promise<string> {
    const settings = this.getSettings();

    if (!this.isConfigurationValid(settings)) {
      return '';
    }

    const content = noteContent.slice(0, settings.maxContentLength);
    const initialPrompt = settings.customPrompt.replace(
      '{max_length}',
      settings.maxTitleLength.toString()
    );

    try {
      const maxAttempts = 3;
      let title = '';

      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        let currentPrompt: string;
        let currentContent: string;

        if (attempt === 1) {
          currentPrompt = initialPrompt;
          currentContent = content;
        } else {
          new Notice(`Title still too long. Refining... (Attempt ${attempt})`);
          currentPrompt = settings.refinePrompt
            .replace('{max_length}', settings.maxTitleLength.toString())
            .replace('{title}', title);
          currentContent = '';
        }

        const rawTitle = await this.callAI(currentPrompt, currentContent);
        title = this.cleanAIResponse(rawTitle);

        if (title.length > 0 && title.length <= settings.maxTitleLength) {
          break;
        }
      }

      let processedTitle = title;
      if (settings.lowerCaseTitles)
        processedTitle = processedTitle.toLowerCase();
      if (settings.removeForbiddenChars)
        processedTitle = sanitizeFilename(processedTitle);

      return truncateTitle(processedTitle, settings.maxTitleLength);
    } catch (error) {
      this.handleError(error, settings);
      return '';
    }
  }

  async makeAICall(prompt: string, content: string = ''): Promise<string> {
    return await this.callAI(prompt, content);
  }

  /**
   * Reformat content to be GitHub Flavored Markdown (GFM) compliant.
   *
   * Uses a UUID-bracketed sentinel boundary to make body extraction deterministic.
   * The AI is asked to wrap its output between `<<GFM_BODY_START_<uuid>>>`
   * and `<<GFM_BODY_END_<uuid>>>` markers. We then extract the substring
   * between those exact markers. If either marker is missing in the response
   * (truncation, refusal, hallucination) the call returns empty string —
   * caller is fail-closed on empty.
   *
   * Why sentinel instead of relying on the model's prose compliance with
   * "Output ONLY the transformed content": prose compliance is unreliable
   * under token pressure; sentinels are deterministic and parseable.
   */
  async reformatForGfm(
    noteContent: string,
    gfmPrompt: string,
    title?: string
  ): Promise<string> {
    const settings = this.getSettings();

    if (!this.isConfigurationValid(settings)) {
      return '';
    }

    try {
      const uuid = generateUuid();
      const startMarker = `<<GFM_BODY_START_${uuid}>>`;
      const endMarker = `<<GFM_BODY_END_${uuid}>>`;

      let prompt = `${gfmPrompt}\n\n${noteContent}`.trim();
      if (title) {
        prompt +=
          '\n\nIMPORTANT: Before reformatting, check if the beginning of the content duplicates the title "' +
          title +
          '". If yes, remove the duplicate lines from the start of the content first, then reformat.';
      }
      // Sentinel instruction: tells the model to wrap output in deterministic
      // boundary markers. Caller extracts between them.
      prompt +=
        `\n\nCRITICAL: Wrap your entire output between these exact two markers ` +
        `and nothing else:\n${startMarker}\n${endMarker}\n` +
        `Do NOT repeat the instructions. Do NOT add explanations before or after.`;

      const rawResponse = await this.callAI(prompt, '');
      if (!rawResponse) return '';

      // Extract body between sentinels. Fail-closed if either marker missing.
      const startIdx = rawResponse.indexOf(startMarker);
      const endIdx = rawResponse.indexOf(endMarker);
      if (startIdx === -1 || endIdx === -1 || endIdx <= startIdx) {
        return '';
      }
      return rawResponse
        .substring(startIdx + startMarker.length, endIdx)
        .trim();
    } catch (error) {
      this.handleError(error, settings);
      return '';
    }
  }

  private async callAI(prompt: string, content: string): Promise<string> {
    const settings = this.getSettings();
    const strategy = this.strategies[settings.aiProvider];

    if (!strategy) {
      throw new Error(`Unsupported AI provider: ${settings.aiProvider}`);
    }

    const config = strategy.buildRequest(prompt, content, settings);
    const response = await requestUrl(config);

    if (response.status !== 200) {
      throw new Error(`API error (${response.status}): ${response.text}`);
    }

    return strategy.parseResponse(response.json);
  }

  private isConfigurationValid(settings: TitleGeneratorSettings): boolean {
    const provider = settings.aiProvider;
    const keys = {
      openai: {
        key: settings.openAiApiKey,
        model: settings.openAiModel,
        name: 'OpenAI',
      },
      anthropic: {
        key: settings.anthropicApiKey,
        model: settings.anthropicModel,
        name: 'Anthropic',
      },
      google: {
        key: settings.googleApiKey,
        model: settings.googleModel,
        name: 'Google Gemini',
      },
      openrouter: {
        key: settings.openRouterApiKey,
        model: settings.openRouterModel,
        name: 'OpenRouter',
      },
      kimi: {
        key: settings.kimiApiKey,
        model: settings.kimiModel,
        name: 'Kimi',
      },
      litellm: {
        key: settings.litellmApiKey,
        model: settings.litellmModel,
        name: 'LiteLLM',
      },
      minimax: {
        key: settings.minimaxApiKey,
        model: settings.minimaxModel,
        name: 'MiniMax',
      },
      zai: {
        key: settings.zaiApiKey,
        model: settings.zaiModel,
        name: 'Z.AI GLM',
      },
    };

    const config = (keys as any)[provider];
    if (!config) {
      new Notice('Invalid AI provider selected.');
      return false;
    }

    if (!config.key.trim() && provider !== 'litellm') {
      new Notice(`${config.name} API key is not set.`, 8000);
      return false;
    }

    if (!config.model) {
      new Notice(`${config.name} model is not selected.`, 8000);
      return false;
    }

    if (provider === 'litellm') {
      if (!settings.litellmBaseUrl.trim()) {
        new Notice('LiteLLM Base URL is not set.', 8000);
        return false;
      }
    }

    return true;
  }

  private handleError(error: any, settings: TitleGeneratorSettings) {
    console.error('Title Generation Error:', error);
    const message = error.message || '';

    if (message.includes('API key is not set')) {
      new Notice(
        `Please set your ${settings.aiProvider.toUpperCase()} API key in settings.`,
        8000
      );
    } else if (message.includes('API error')) {
      new Notice(
        `AI service error: ${message}. Check key and connection.`,
        6000
      );
    } else {
      new Notice(`Title generation failed: ${message}`, 5000);
    }
  }

  private cleanAIResponse(response: string): string {
    if (!response) return '';
    let text = response.trim();

    // Remove thinking blocks
    text = text.replace(/<think>[\s\S]*?<\/think>/g, '').trim();

    const lines = text
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    let best = '';

    const fillerRegex =
      /^(Title:|Generated title:|Suggested title:|The title:|A title:|Here's the title:|Sure, here|I'll|I would|Based on)/i;

    for (const line of lines) {
      if (!fillerRegex.test(line)) {
        best = line;
        break;
      }
    }

    if (!best && lines.length > 0) best = lines[0];

    return best
      .replace(
        /^(Title:|Generated title:|Suggested title:|The title:|A title:|Here's the title:)\s*/i,
        ''
      )
      .replace(/["']/g, '')
      .trim();
  }
}
