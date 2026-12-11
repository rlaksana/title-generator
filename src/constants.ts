/**
 * Constants for the Title Generator plugin
 * Centralized location for all hardcoded values
 */

export const PLUGIN_NAME = 'Forge';
export const PLUGIN_ID = 'title-generator';

// Model Configuration
export const MODEL_CONFIG = {
  CACHE_DURATION: 3600000, // 1 hour in milliseconds
  DEFAULT_TEMPERATURE: 0.3,
  MIN_TEMPERATURE: 0.0,
  MAX_TEMPERATURE: 1.0,
  TEMPERATURE_STEP: 0.01,

  // Model filtering
  OPENAI_FILTER: 'gpt',
  ANTHROPIC_FILTER: 'claude',
  GOOGLE_FILTER: 'gemini',
} as const;

// Title Generation Configuration
export const TITLE_CONFIG = {
  DEFAULT_MAX_LENGTH: 60,
  MIN_MAX_LENGTH: 10,
  MAX_MAX_LENGTH: 500,
  DEFAULT_MAX_CONTENT_LENGTH: 2000,
  MIN_MAX_CONTENT_LENGTH: 100,
  MAX_MAX_CONTENT_LENGTH: 10000,

  // Generation attempts
  MAX_GENERATION_ATTEMPTS: 3,

  // Default prompts
  DEFAULT_PROMPT:
    'Create a concise title for this text. Respond with ONLY the title - no explanations, quotes, or extra text. Maximum {max_length} characters.',
  DEFAULT_REFINE_PROMPT:
    'Make this title shorter (under {max_length} characters): "{title}". Respond with ONLY the new title.',

  // Forbidden filename characters (OS-specific)
  FORBIDDEN_CHARS: /[<>:"\/\\|?*\x00-\x1F]/g,

  // Fallback title
  FALLBACK_TITLE: 'Untitled',
} as const;

/** Internal prompt for the AI diagram-repair pass (not user-editable).
 *  Fired only when deterministic repair cannot prove a mermaid block valid. */
export const GFM_REPAIR_PROMPT =
  'You repair ONE Mermaid diagram for a GitHub Gist. The input is a diagram block that rendered as "Unable to render" or could not be validated.\n' +
  'Return exactly ONE fenced ```mermaid block and nothing else.\n' +
  '- Keep every node, edge and label from the input; keep its diagram type unless the input has none\n' +
  '- Use short alphanumeric node ids and quote every label: A["Label"]\n' +
  '- One shape per node: A["Label"]. Two shapes on one node (`A["x"]("y")`) is a parse error\n' +
  '- Process/architecture: `flowchart TD` or `flowchart LR`. Arrows: -->, ---, -.->, ==>. Edge label: A -->|"text"| B\n' +
  '- No HTML except <br/> inside quoted labels. No click, no %%{init}%%, no style/class directives\n' +
  '- Max 20 nodes. If the input is not a diagram, return only NONE';

/** Internal prompt for rebuilding a layout whose structure was lost in a copy
 *  (cards/widget/diagram flattened into short paragraphs). */
export const GFM_LAYOUT_PROMPT =
  'You rebuild a layout that lost its structure when copied from a chat or UI. The input is a run of short label lines that used to be cards, a diagram, or a widget.\n' +
  'Return GFM markdown that keeps every label and value from the input:\n' +
  '- A diagram or architecture -> one fenced ```mermaid flowchart (short ids, quoted labels, max 15 nodes)\n' +
  '- A set of labeled values or a widget -> a GFM table with a header row and a separator row\n' +
  '- A hierarchy or plain list -> a nested bullet list\n' +
  'Do not invent, merge, reorder or drop labels. Do not add explanations. If the input is ordinary prose and not a layout, return only NONE';

// UI Configuration
export const UI_CONFIG = {
  // Notifications
  NOTIFICATION_DURATION: {
    SHORT: 3000,
    MEDIUM: 5000,
    LONG: 8000,
  },

  // Loading states
  LOADING_TIMEOUT: 10000, // 10 seconds

  // Search/dropdown configuration
  SEARCH_DEBOUNCE: 300,
  MAX_DROPDOWN_HEIGHT: 200,

  // CSS Classes
  CSS_CLASSES: {
    SEARCH_CONTAINER: 'model-search-container',
    SEARCH_RESULTS: 'search-results',
    SEARCH_ITEM: 'search-result-item',
    SEARCH_ITEM_SELECTED: 'is-selected',
    SEARCH_ITEM_HOVER: 'search-result-item:hover',
  },
} as const;

// Error Messages
export const ERROR_MESSAGES = {
  // Configuration errors
  NO_API_KEY: 'API key is not set. Please configure it in plugin settings.',
  NO_MODEL_SELECTED:
    'Model is not selected. Please select a model in the plugin settings.',
  INVALID_PROVIDER:
    'Invalid AI provider selected. Please check plugin settings.',

  // API errors
  API_ERROR: 'API service error. Check your API key and internet connection.',
  NETWORK_ERROR: 'Network error. Please check your internet connection.',
  TIMEOUT_ERROR: 'Request timed out. Please try again.',
  RATE_LIMIT_ERROR: 'Rate limit exceeded. Please wait and try again.',

  // Generation errors
  GENERATION_FAILED: 'Title generation failed. Please try again.',
  EMPTY_CONTENT: 'Note is empty. Cannot generate title.',
  INVALID_RESPONSE: 'Invalid response from AI service.',

  // File operation errors
  FILE_NOT_FOUND: 'File not found or cannot be accessed.',
  RENAME_FAILED: 'Failed to rename file. Please try again.',

  // Generic errors
  UNEXPECTED_ERROR: 'An unexpected error occurred. Please try again.',
  CONFIGURATION_ERROR: 'Configuration error. Please check your settings.',
} as const;

// Success Messages
export const SUCCESS_MESSAGES = {
  TITLE_GENERATED: 'Title generated successfully',
  SETTINGS_SAVED: 'Settings saved successfully',
  MODELS_LOADED: 'Models loaded successfully',
  BATCH_COMPLETE: 'Batch title generation completed',
} as const;

// Validation Rules
export const VALIDATION_RULES = {
  API_KEY: {
    MIN_LENGTH: 10,
    MAX_LENGTH: 200,
    PATTERN: /^[a-zA-Z0-9\-_\.]+$/,
  },

  MODEL_NAME: {
    MIN_LENGTH: 1,
    MAX_LENGTH: 100,
    PATTERN: /^[a-zA-Z0-9\-_\.]+$/,
  },

  PROMPT: {
    MIN_LENGTH: 10,
    MAX_LENGTH: 1000,
    REQUIRED_PLACEHOLDER: '{max_length}',
  },

  REFINE_PROMPT: {
    MIN_LENGTH: 10,
    MAX_LENGTH: 1000,
    REQUIRED_PLACEHOLDERS: ['{max_length}', '{title}'],
  },
} as const;

// File Extensions
export const FILE_EXTENSIONS = {
  MARKDOWN: '.md',
  JSON: '.json',
  JAVASCRIPT: '.js',
  TYPESCRIPT: '.ts',
} as const;

// Regular expressions for cleaning AI responses
export const RESPONSE_CLEANING = {
  THINK_TAGS: /<think>[\s\S]*?<\/think>/g,
  PREFIXES:
    /^(Title:|Generated title:|Suggested title:|The title:|A title:|Here's the title:|Sure, here|I'll|I would|Based on)/i,
  QUOTES: /["']/g,
  MULTIPLE_SPACES: /\s+/g,
  LEADING_TRAILING_DOTS: /^[ .]+|[ .]+$/g,
} as const;
