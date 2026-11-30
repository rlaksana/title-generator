import { requestUrl } from 'obsidian';
import { showProblem } from './noticeService';
import type {
  AIProvider,
  TitleGeneratorSettings,
  CachedModels,
  ModelCapabilities,
} from './types';
import { normalizeCustomUrl } from './aiService';
import { CAPABILITIES_VERSION, parseAnthropicCapabilities, parseOpenRouterCapabilities } from './effortService';

interface QueryModelsResult {
  models: string[];
  capabilities?: Record<string, ModelCapabilities>;
}

/**
 * Service for querying and managing AI provider models
 */
export class ModelService {
  private getSettings: () => TitleGeneratorSettings;
  private saveSettings: () => Promise<void>;

  constructor(
    getSettings: () => TitleGeneratorSettings,
    saveSettings: () => Promise<void>
  ) {
    this.getSettings = getSettings;
    this.saveSettings = saveSettings;
  }

  /**
   * Get models for a provider from the cache.
   * This function does NOT query the API.
   */
  async getModels(provider: AIProvider): Promise<string[]> {
    const settings = this.getSettings();
    const cached = settings.cachedModels[provider];
    return cached?.models || [];
  }

  /**
   * Force refresh models for a provider
   */
  async refreshModels(
    provider: AIProvider,
    config?: Partial<TitleGeneratorSettings>
  ): Promise<string[]> {
    const settings = this.getSettings();

    // Set loading state
    settings.modelLoadingState[provider] = true;
    await this.saveSettings();

    try {
      const result = await this.queryModels(provider, config);
      await this.cacheModels(provider, result);
      return result.models;
    } catch (error) {
      console.error(`Failed to refresh models for ${provider}:`, error);
      const errorMessage = this.getErrorMessage(error);
      await this.cacheError(provider, errorMessage);
      showProblem(`Failed to load models for ${provider}: ${errorMessage}`);
      return [];
    } finally {
      // Clear loading state
      settings.modelLoadingState[provider] = false;
      await this.saveSettings();
    }
  }

  /**
   * Query models from API for specific provider
   */
  private async queryModels(
    provider: AIProvider,
    config?: Partial<TitleGeneratorSettings>
  ): Promise<QueryModelsResult> {
    // Use provided config first, then fall back to stored settings
    const settings = { ...this.getSettings(), ...config };

    switch (provider) {
      case 'openai':
        return this.queryOpenAIModels(settings);
      case 'anthropic':
        return this.queryAnthropicModels(settings);
      case 'google':
        return this.queryGoogleModels(settings);
      case 'openrouter':
        return this.queryOpenRouterModels(settings);
      case 'kimi':
        return this.queryKimiModels(settings);
      case 'minimax':
        return this.queryMinimaxModels(settings);
      case 'zai':
        return this.queryZaiModels(settings);
      default:
        throw new Error(`Unsupported provider: ${provider}`);
    }
  }

  private async queryOpenAIModels(
    settings: TitleGeneratorSettings
  ): Promise<QueryModelsResult> {
    if (!settings.openAiApiKey.trim()) {
      throw new Error('OpenAI API key not set');
    }

    const response = await requestUrl({
      url: 'https://api.openai.com/v1/models',
      method: 'GET',
      headers: {
        Authorization: `Bearer ${settings.openAiApiKey}`,
      },
    });

    if (response.status !== 200) {
      throw new Error(
        `OpenAI API error (${response.status}): ${response.text}`
      );
    }

    const data = response.json;

    if (!data.data || !Array.isArray(data.data)) {
      throw new Error('Invalid response format from OpenAI API');
    }

    return {
      models: data.data
        .filter(
          (model: any) =>
            model.id && (model.id.includes('gpt') || /^o\d/.test(model.id))
        )
        .map((model: any) => model.id)
        .sort(),
    };
  }

  private async queryAnthropicModels(
    settings: TitleGeneratorSettings
  ): Promise<QueryModelsResult> {
    if (!settings.anthropicApiKey.trim()) {
      throw new Error('Anthropic API key not set');
    }

    const baseUrl = normalizeCustomUrl(settings.customAnthropicUrl) || 'https://api.anthropic.com';
    const url = `${baseUrl}/v1/models?limit=1000`;
    const headers = {
      'x-api-key': settings.anthropicApiKey,
    };

    // Capability fields (capabilities.effort/thinking) require a recent
    // version on the models endpoint. Messages keep 2023-06-01.
    let capabilitiesSupported = true;
    let response = await requestUrl({
      url,
      method: 'GET',
      headers: { ...headers, 'anthropic-version': '2026-10-21' },
    });

    // Older proxies may reject the capability-gated version. Fall back to the
    // long-standing version so model refresh keeps working without levels.
    if (response.status !== 200) {
      capabilitiesSupported = false;
      response = await requestUrl({
        url,
        method: 'GET',
        headers: { ...headers, 'anthropic-version': '2023-06-01' },
      });
    }

    if (response.status !== 200) {
      throw new Error(
        `Anthropic API error (${response.status}): ${response.text}`
      );
    }

    const data = response.json;

    if (!data.data || !Array.isArray(data.data)) {
      throw new Error('Invalid response format from Anthropic API');
    }

    return {
      models: data.data.map((model: any) => model.id).sort(),
      capabilities: capabilitiesSupported
        ? parseAnthropicCapabilities(data.data)
        : undefined,
    };
  }

  private async queryGoogleModels(
    settings: TitleGeneratorSettings
  ): Promise<QueryModelsResult> {
    if (!settings.googleApiKey.trim()) {
      throw new Error('Google API key not set');
    }

    const response = await requestUrl({
      url: `https://generativelanguage.googleapis.com/v1beta/models?key=${settings.googleApiKey}`,
      method: 'GET',
    });

    if (response.status !== 200) {
      throw new Error(
        `Google API error (${response.status}): ${response.text}`
      );
    }

    const data = response.json;

    if (!data.models || !Array.isArray(data.models)) {
      throw new Error('Invalid response format from Google API');
    }

    const capabilities: Record<string, ModelCapabilities> = {};
    for (const model of data.models) {
      const id = model.name.replace('models/', '');
      // Google may omit the flag rather than send false; only store booleans.
      if (typeof model.thinking === 'boolean') {
        capabilities[id] = { supportsThinking: model.thinking };
      }
    }

    return {
      models: data.models
        .filter((model: any) =>
          model.supportedGenerationMethods?.includes('generateContent')
        )
        .map((model: any) => model.name.replace('models/', ''))
        .sort(),
      capabilities:
        Object.keys(capabilities).length > 0 ? capabilities : undefined,
    };
  }

  private async queryKimiModels(
    settings: TitleGeneratorSettings
  ): Promise<QueryModelsResult> {
    if (!settings.kimiApiKey.trim()) {
      throw new Error('Kimi API key not set');
    }

    const response = await requestUrl({
      url: 'https://api.kimi.com/coding/v1/models',
      method: 'GET',
      headers: {
        'x-api-key': settings.kimiApiKey,
        'anthropic-version': '2023-06-01',
      },
    });

    if (response.status !== 200) {
      throw new Error(
        `Kimi API error (${response.status}): ${response.text}`
      );
    }

    const data = response.json;

    if (!data.data || !Array.isArray(data.data)) {
      throw new Error('Invalid response format from Kimi API');
    }

    return {
      models: data.data.map((model: any) => model.id).sort(),
    };
  }

  private async queryMinimaxModels(
    settings: TitleGeneratorSettings
  ): Promise<QueryModelsResult> {
    if (!settings.minimaxApiKey.trim()) {
      throw new Error('MiniMax API key not set');
    }

    const response = await requestUrl({
      url: 'https://api.minimax.io/anthropic/v1/models',
      method: 'GET',
      headers: {
        'x-api-key': settings.minimaxApiKey,
        'anthropic-version': '2023-06-01',
      },
    });

    if (response.status !== 200) {
      throw new Error(
        `MiniMax API error (${response.status}): ${response.text}`
      );
    }

    const data = response.json;

    if (!data.data || !Array.isArray(data.data)) {
      throw new Error('Invalid response format from MiniMax API');
    }

    return {
      models: data.data.map((model: any) => model.id).sort(),
    };
  }

  private async queryZaiModels(
    settings: TitleGeneratorSettings
  ): Promise<QueryModelsResult> {
    if (!settings.zaiApiKey.trim()) {
      throw new Error('Z.AI API key not set');
    }

    const response = await requestUrl({
      url: 'https://api.z.ai/api/anthropic/v1/models',
      method: 'GET',
      headers: {
        'x-api-key': settings.zaiApiKey,
        'anthropic-version': '2023-06-01',
      },
    });

    if (response.status !== 200) {
      throw new Error(`Z.AI API error (${response.status}): ${response.text}`);
    }

    const data = response.json;

    if (!data.data || !Array.isArray(data.data)) {
      throw new Error('Invalid response format from Z.AI API');
    }

    return {
      models: data.data.map((model: any) => model.id).sort(),
    };
  }

  private async queryOpenRouterModels(
    settings: TitleGeneratorSettings
  ): Promise<QueryModelsResult> {
    if (!settings.openRouterApiKey.trim()) {
      throw new Error('OpenRouter API key not set');
    }

    const response = await requestUrl({
      url: 'https://openrouter.ai/api/v1/models',
      method: 'GET',
      headers: {
        Authorization: `Bearer ${settings.openRouterApiKey}`,
      },
    });

    if (response.status !== 200) {
      throw new Error(
        `OpenRouter API error (${response.status}): ${response.text}`
      );
    }

    const data = response.json;

    if (!data.data || !Array.isArray(data.data)) {
      throw new Error('Invalid response format from OpenRouter API');
    }

    return {
      models: data.data.map((model: any) => model.id).sort(),
      capabilities: parseOpenRouterCapabilities(data.data),
    };
  }

  private async cacheModels(
    provider: AIProvider,
    result: QueryModelsResult
  ): Promise<void> {
    const settings = this.getSettings();
    settings.cachedModels[provider] = {
      models: result.models,
      lastUpdated: Date.now(),
      capabilities: result.capabilities,
      // Stamp only when capability data actually arrived. Stamping an empty
      // response would suppress the "refresh to detect" hint forever.
      capabilitiesVersion: result.capabilities
        ? CAPABILITIES_VERSION
        : undefined,
    };
    await this.saveSettings();
  }

  private async cacheError(provider: AIProvider, error: string): Promise<void> {
    const settings = this.getSettings();
    const existing = settings.cachedModels[provider];
    settings.cachedModels[provider] = {
      models: existing?.models || [],
      lastUpdated: existing?.lastUpdated || 0,
      error,
      // Preserve capabilities discovered by an earlier successful refresh.
      capabilities: existing?.capabilities,
      capabilitiesVersion: existing?.capabilitiesVersion,
    };
    await this.saveSettings();
  }

  /**
   * Check if models are currently loading for a provider
   */
  isLoading(provider: AIProvider): boolean {
    const settings = this.getSettings();
    return settings.modelLoadingState[provider] || false;
  }

  /**
   * Get cached model info for a provider
   */
  getCachedInfo(provider: AIProvider): CachedModels | undefined {
    const settings = this.getSettings();
    return settings.cachedModels[provider];
  }

  private getErrorMessage(error: any): string {
    if (typeof error === 'string') {
      return error;
    }

    if (error?.message) {
      const message = error.message.toLowerCase();

      // Common error patterns
      if (message.includes('unauthorized') || message.includes('401')) {
        return 'Invalid API key. Please check your credentials.';
      }

      if (message.includes('forbidden') || message.includes('403')) {
        return 'Access denied. Please check your API key permissions.';
      }

      if (message.includes('not found') || message.includes('404')) {
        return 'API endpoint not found. Please check your configuration.';
      }

      if (message.includes('network') || message.includes('fetch')) {
        return 'Network error. Please check your internet connection.';
      }

      if (message.includes('timeout')) {
        return 'Request timed out. Please try again.';
      }

      if (message.includes('rate limit') || message.includes('429')) {
        return 'Rate limit exceeded. Please wait and try again.';
      }

      if (message.includes('server error') || message.includes('500')) {
        return 'Server error. Please try again later.';
      }

      return error.message;
    }

    return 'Unknown error occurred';
  }
}
