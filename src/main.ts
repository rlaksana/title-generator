import {
  App,
  Editor,
  MarkdownView,
  Notice,
  Plugin,
  Setting,
  TFile,
  WorkspaceLeaf,
  normalizePath,
  Modal,
} from 'obsidian';
import path from 'path-browserify';
import { AIService } from './aiService';
import { DEFAULT_SETTINGS, TitleGeneratorSettingTab } from './settings';
import { initializeLogger, getLogger, updateLoggerConfig } from './logger';
import { initializeErrorHandler, getErrorHandler } from './errorHandler';
import {
  initializeValidationService,
  getValidationService,
} from './validation';
import {
  PLUGIN_NAME,
  UI_CONFIG,
  GFM_REPAIR_PROMPT,
  GFM_LAYOUT_PROMPT,
} from './constants';
import { GfmService } from './gfmService';
import {
  repairGfmLayout,
  acceptRepairedDiagram,
  acceptRepairedLayout,
  resolveDegradedBlocks,
} from './layoutRepair';
import { GistService } from './gistService';
import type {
  TitleGeneratorSettings,
  FileOperationResult,
  BatchOperationProgress,
} from './types';

export default class TitleGeneratorPlugin extends Plugin {
  settings: TitleGeneratorSettings;
  aiService: AIService;
  gfmService: GfmService;
  gistService: GistService;
  private logger = initializeLogger({
    debugMode: false,
    pluginName: PLUGIN_NAME,
  });
  private errorHandler = initializeErrorHandler();
  private validationService = initializeValidationService();

  async onload() {
    try {
      await this.loadSettings();
      this.addStyles();

      // Update logger with current debug mode setting
      updateLoggerConfig({ debugMode: this.settings.debugMode });

      // Initialize AI service with enhanced error handling
      this.aiService = new AIService(() => this.settings);

      // Initialize GFM service
      this.gfmService = new GfmService();

      // Initialize Gist service
      this.gistService = new GistService(() => ({
        githubPat: this.settings.githubPat,
        enableGistAutoShare: this.settings.enableGistAutoShare,
      }));

      this.addCommand({
        id: 'generate-title',
        name: 'Rename & Share to Gist',
        editorCallback: (editor: Editor) => this.generateTitleForEditor(editor),
      });

      this.addCommand({
        id: 'copy-title-gist-link',
        name: 'Copy Gist Link',
        // callback, not editorCallback: the command reads the file via
        // getActiveFile() and must also work in Reading view, where
        // editorCallback-gated commands silently do nothing.
        callback: () => {
          const file = this.app.workspace.getActiveFile();
          if (!file) {
            new Notice('No active file found.');
            return;
          }
          this.copyTitleAndGistLink(file);
        },
      });

      this.addCommand({
        id: 'paste-and-share-to-gist',
        name: 'Paste & Share to Gist',
        // Mod=Ctrl, Meta=Win on Windows — in-app fallback; the global
        // Ctrl+Win+G path goes through the obsidian:// protocol handler below
        // (AHK intercepts the keystroke before Obsidian sees it when running).
        hotkeys: [{ modifiers: ['Mod', 'Meta'], key: 'G' }],
        callback: () => this.pasteAndShareToGist(),
      });

      this.addCommand({
        id: 'paste-to-note',
        name: 'Paste to new note',
        callback: async () => {
          try {
            // Check for required keys (AI key only, no Gist needed)
            const ready = await this.checkAndPromptForKeys(false);
            if (!ready) return;

            const clipboardText = await navigator.clipboard.readText();
            if (!clipboardText.trim()) {
              new Notice('Clipboard is empty.');
              return;
            }
            // Check if current tab is empty (no MarkdownView = "No file is open")
            // If empty, reuse the tab. If not empty, create a new tab.
            const activeView =
              this.app.workspace.getActiveViewOfType(MarkdownView);
            let leaf: WorkspaceLeaf;
            if (!activeView) {
              // Empty tab - use the current leaf
              leaf = this.app.workspace.getLeaf(false)!;
            } else {
              // Has content - create a new tab
              leaf = this.app.workspace.getLeaf('tab');
            }
            // Create a new untitled note and open it in the leaf
            const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
            const filename = `Paste-${timestamp}.md`;
            const newFile = await this.app.vault.create(filename, '');
            await leaf.openFile(newFile);
            // Wait for the file to be available
            let activeFile: TFile | null = null;
            let attempts = 0;
            while (attempts < 20) {
              activeFile = this.app.workspace.getActiveFile();
              if (activeFile) break;
              await new Promise((resolve) => setTimeout(resolve, 100));
              attempts++;
            }
            if (!activeFile) {
              new Notice('Failed to create new note.');
              return;
            }
            // Replace content with clipboard
            if (leaf.view) {
              const editor = (leaf.view as any).editor as Editor | null;
              if (editor) editor.replaceSelection(clipboardText);
            }
            // Normal flow - no forced GFM or Gist
            await this.processSingleFile(activeFile, clipboardText);
          } catch (error) {
            new Notice(`Failed to paste to note: ${(error as Error).message}`);
          }
        },
      });

      this.addCommand({
        id: 'update-gist',
        name: 'Update Gist',
        editorCallback: async (editor: Editor) => {
          const file = this.app.workspace.getActiveFile();
          if (!file) {
            new Notice('No active file found.');
            return;
          }
          await this.updateGistForFile(file);
        },
      });

      this.registerEvent(
        this.app.workspace.on('file-menu', (menu, file) => {
          if (file instanceof TFile && file.extension === 'md') {
            menu.addItem((item) =>
              item
                .setTitle('Rename & Share to Gist')
                .setIcon('lucide-edit-3')
                .onClick(() => this.generateTitleForFile(file))
            );
            menu.addItem((item) =>
              item
                .setTitle('Update Gist')
                .setIcon('lucide-refresh-cw')
                .onClick(() => this.updateGistForFile(file))
            );
          }
        })
      );

      this.registerEvent(
        this.app.workspace.on('files-menu', (menu, files) => {
          const markdownFiles = files.filter(
            (f) => f instanceof TFile && f.extension === 'md'
          ) as TFile[];

          if (markdownFiles.length > 0) {
            menu.addItem((item) =>
              item
                .setTitle(
                  `Rename ${markdownFiles.length} Titles & Share to Gist`
                )
                .setIcon('lucide-edit-3')
                .onClick(() =>
                  this.generateTitlesForMultipleFiles(markdownFiles)
                )
            );
          }
        })
      );

      this.addSettingTab(new TitleGeneratorSettingTab(this.app, this));

      // External trigger entry point (e.g. global OS hotkey via AutoHotkey):
      // obsidian://title-generator-paste-gist
      this.registerObsidianProtocolHandler(
        'title-generator-paste-gist',
        () => this.pasteAndShareToGist()
      );

      // Register vault delete event to auto-delete corresponding Gist
      this.registerEvent(
        this.app.vault.on('delete', async (file) => {
          if (!(file instanceof TFile) || file.extension !== 'md') return;

          // Look up gist_id from the persistent map
          const filePath = file.path;
          let gistIdToDelete: string | undefined;

          for (const [gistId, entry] of Object.entries(
            this.settings.gistFileMap
          )) {
            if (entry.path === filePath) {
              gistIdToDelete = gistId;
              break;
            }
          }

          if (!gistIdToDelete) return;

          // Attempt to delete the Gist
          const result = await this.gistService.deleteGist(gistIdToDelete);

          // Clean up the map
          delete this.settings.gistFileMap[gistIdToDelete];
          await this.saveSettings();

          if (!result.success) {
            new Notice('Failed to delete Gist from GitHub');
          }
        })
      );

      this.logger.info('Plugin loaded successfully');
    } catch (error) {
      this.errorHandler.handleError(error as Error, {
        context: 'plugin-onload',
      });
    }
  }

  addStyles() {
    const css = `
      .${UI_CONFIG.CSS_CLASSES.SEARCH_CONTAINER} {
        position: relative;
      }
      .${UI_CONFIG.CSS_CLASSES.SEARCH_CONTAINER} input {
        width: 100%;
        box-sizing: border-box;
      }
      .${UI_CONFIG.CSS_CLASSES.SEARCH_RESULTS} {
        position: absolute;
        top: 100%;
        left: 0;
        right: 0;
        background-color: var(--background-secondary);
        border: 1px solid var(--background-modifier-border);
        border-radius: var(--radius-m);
        z-index: 10;
        max-height: ${UI_CONFIG.MAX_DROPDOWN_HEIGHT}px;
        overflow-y: auto;
        min-width: 100%;
        box-sizing: border-box;
      }
      .${UI_CONFIG.CSS_CLASSES.SEARCH_ITEM} {
        padding: 8px 12px;
        cursor: pointer;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .${UI_CONFIG.CSS_CLASSES.SEARCH_ITEM_HOVER} {
        background-color: var(--background-modifier-hover);
      }
      .${UI_CONFIG.CSS_CLASSES.SEARCH_ITEM}.${UI_CONFIG.CSS_CLASSES.SEARCH_ITEM_SELECTED} {
        background-color: var(--background-modifier-success);
        color: var(--text-on-accent);
      }
    `;
    const styleEl = document.createElement('style');
    styleEl.id = 'title-generator-styles';
    styleEl.innerHTML = css;
    document.head.appendChild(styleEl);
    this.register(() => styleEl.remove());
  }

  // Single-flight guard: keyboard auto-repeat or a double-fired obsidian://
  // URI can invoke this twice within a second; overlapping runs race on
  // getActiveFile() and leave one pasted note unprocessed.
  private pasteGistInFlight = false;

  // Entry point shared by the command, its in-app default hotkey, and the
  // obsidian://title-generator-paste-gist protocol handler (global hotkey path)
  private async pasteAndShareToGist(): Promise<void> {
    if (this.pasteGistInFlight) {
      new Notice('Paste & Share to Gist is already running.');
      return;
    }
    this.pasteGistInFlight = true;
    try {
      await this.pasteAndShareToGistInner();
    } finally {
      this.pasteGistInFlight = false;
    }
  }

  private async pasteAndShareToGistInner(): Promise<void> {
    try {
      // Check for required keys (needs Gist)
      const ready = await this.checkAndPromptForKeys(true);
      if (!ready) return;

      const clipboardText = await navigator.clipboard.readText();
      if (!clipboardText.trim()) {
        new Notice('Clipboard is empty.');
        return;
      }
      // Check if current tab is empty (no MarkdownView = "No file is open")
      // If empty, reuse the tab. If not empty, create a new tab.
      const activeView = this.app.workspace.getActiveViewOfType(MarkdownView);
      let leaf: WorkspaceLeaf;
      if (!activeView) {
        // Empty tab - use the current leaf
        leaf = this.app.workspace.getLeaf(false)!;
      } else {
        // Has content - create a new tab
        leaf = this.app.workspace.getLeaf('tab');
      }
      // Create a new untitled note and open it in the leaf
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
      const filename = `Paste-${timestamp}.md`;
      const newFile = await this.app.vault.create(filename, '');
      await leaf.openFile(newFile);
      // Wait for the file to be available
      let activeFile: TFile | null = null;
      let attempts = 0;
      while (attempts < 20) {
        activeFile = this.app.workspace.getActiveFile();
        if (activeFile) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
        attempts++;
      }
      if (!activeFile) {
        new Notice('Failed to create new note.');
        return;
      }
      // Replace content with clipboard
      if (leaf.view) {
        const editor = (leaf.view as any).editor as Editor | null;
        if (editor) editor.replaceSelection(clipboardText);
      }
      await this.processSingleFile(activeFile, clipboardText, {
        forceGfm: true,
        forceGist: true,
      });
    } catch (error) {
      new Notice(`Failed to paste and share: ${(error as Error).message}`);
    }
  }

  async loadSettings() {
    let loadedData = (await this.loadData()) || {};

    // Migration for a typo in a previous version
    if (loadedData.openaiModel && !loadedData.openAiModel) {
      if ((loadedData as any).debugMode)
        console.log('Migrating old setting `openaiModel` to `openAiModel`');
      loadedData.openAiModel = loadedData.openaiModel;
      delete loadedData.openaiModel;
    }

    // Migrate legacy provider-specific reasoning controls into the unified
    // effort map. Only fills providers the user has not set yet.
    const storedEffort = (loadedData as any).effort || {};
    const effort = { ...DEFAULT_SETTINGS.effort, ...storedEffort };

    if (!storedEffort.google && loadedData.googleThinkingLevel) {
      effort.google =
        loadedData.googleThinkingLevel === 'OFF'
          ? 'default'
          : String(loadedData.googleThinkingLevel).toLowerCase();
    }
    if (
      !storedEffort.openrouter &&
      loadedData.openRouterReasoningEnabled === false
    ) {
      effort.openrouter = 'none';
    }

    (loadedData as any).effort = effort;

    this.settings = Object.assign({}, DEFAULT_SETTINGS, loadedData);
    // gfmPrompt has no UI editor, so a stored copy is always a stale default.
    // Force the shipped prompt so prompt fixes reach existing installs.
    this.settings.gfmPrompt = DEFAULT_SETTINGS.gfmPrompt;
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  private async generateTitleForEditor(editor: Editor): Promise<void> {
    try {
      // Check for required keys
      const ready = await this.checkAndPromptForKeys(false);
      if (!ready) return;

      const activeFile = this.app.workspace.getActiveFile();
      if (!activeFile) {
        this.errorHandler.handleError(new Error('No active file found'), {
          context: 'generate-title-editor',
        });
        return;
      }
      const content = editor.getValue();
      await this.processSingleFile(activeFile, content);
    } catch (error) {
      this.errorHandler.handleError(error as Error, {
        context: 'generate-title-editor',
      });
    }
  }

  private async generateTitleForFile(file: TFile): Promise<void> {
    try {
      // Check for required keys
      const ready = await this.checkAndPromptForKeys(false);
      if (!ready) return;

      const content = await this.app.vault.cachedRead(file);
      await this.processSingleFile(file, content);
    } catch (error) {
      this.errorHandler.handleError(error as Error, {
        context: 'generate-title-file',
        file: file.path,
      });
    }
  }

  private async generateTitlesForMultipleFiles(files: TFile[]): Promise<void> {
    // Check for required keys
    const ready = await this.checkAndPromptForKeys(false);
    if (!ready) return;

    const total = files.length;
    const statusBarItem = this.addStatusBarItem();
    const progress: BatchOperationProgress = {
      total,
      processed: 0,
      succeeded: 0,
      failed: 0,
    };

    const updateStatus = () => {
      statusBarItem.setText(
        `Generating titles: ${progress.processed}/${total} (${progress.succeeded} succeeded, ${progress.failed} failed)`
      );
    };

    updateStatus();
    this.logger.info(`Starting batch title generation for ${total} files`);

    const errors: Error[] = [];

    for (const file of files) {
      progress.current = file.basename;
      try {
        await this.generateTitleForFile(file);
        progress.succeeded++;
        this.logger.debug(`Successfully generated title for ${file.path}`);
      } catch (error) {
        progress.failed++;
        errors.push(error as Error);
        this.logger.error(`Failed to generate title for ${file.path}`, error);
      } finally {
        progress.processed++;
        updateStatus();
      }
    }

    if (errors.length > 0) {
      this.errorHandler.handleMultipleErrors(errors, {
        context: 'batch-generation',
      });
    }

    statusBarItem.setText(
      `Title generation complete: ${progress.succeeded} succeeded, ${progress.failed} failed`
    );
    setTimeout(
      () => statusBarItem.remove(),
      UI_CONFIG.NOTIFICATION_DURATION.MEDIUM
    );

    this.logger.info(`Batch title generation completed`, progress);
  }

  private async processSingleFile(
    file: TFile,
    content: string,
    options?: { forceGfm?: boolean; forceGist?: boolean }
  ): Promise<FileOperationResult> {
    if (!content.trim()) {
      const error = this.errorHandler.createGenerationError(
        'Note is empty. Cannot generate title.'
      );
      this.errorHandler.handleError(error);
      return { success: false, originalPath: file.path, error: error.message };
    }

    const statusBarItem = this.addStatusBarItem();
    statusBarItem.setText('Generating title...');

    try {
      this.logger.debug(`Generating title for file: ${file.path}`);
      const newTitle = await this.aiService.generateTitle(content);

      if (newTitle) {
        // Sanitize the generated title
        const sanitizedTitle =
          this.validationService.sanitizeFilename(newTitle);

        let finalContent = content;
        let snapPathForNotice: string | undefined;
        const { frontmatter, body: bodyWithoutFrontmatter } =
          this.splitFrontmatter(content);

        // Reformat body to GFM if enabled (or forced by command)
        if (this.settings.enableGfmReformatting || options?.forceGfm) {
          // Input cap is SSOT with the title path: the same maxContentLength
          // setting decides how much content may be sent to the AI. Longer
          // bodies skip reformat (the response would be truncated mid-stream)
          // and the file is saved with raw content instead.
          if (bodyWithoutFrontmatter.length > this.settings.maxContentLength) {
            new Notice(
              `Body too long for AI GFM reformat (${bodyWithoutFrontmatter.length} > ${this.settings.maxContentLength} chars). Skipping reformat — file saved with raw content.`,
              8000
            );
          } else {
            statusBarItem.setText('Reformatting body for Gist...');
            const reformatted = await this.aiService.reformatForGfm(
              bodyWithoutFrontmatter,
              this.settings.gfmPrompt,
              sanitizedTitle
            );
            if (!reformatted) {
              // Fail-closed: GFM was requested but AI returned empty/errored.
              // Do NOT rename the file, do NOT publish to Gist, do NOT silently
              // fall back to the raw content.
              statusBarItem.setText('');
              const error = this.errorHandler.createGenerationError(
                'GFM reformatting failed (AI call returned empty or errored). ' +
                  'File not renamed and not published. Please retry.'
              );
              this.errorHandler.handleError(error);
              return {
                success: false,
                originalPath: file.path,
                error: error.message,
              };
            }

            // Reconstruct the full prompt sent to AI for echo detection
            let sentPrompt =
              `${this.settings.gfmPrompt}\n\n${bodyWithoutFrontmatter}`.trim();
            if (sanitizedTitle) {
              sentPrompt +=
                '\n\nIMPORTANT: Before reformatting, check if the beginning of the content duplicates the title "' +
                sanitizedTitle +
                '". If yes, remove the duplicate lines from the start of the content first, then reformat.';
            }
            sentPrompt +=
              '\n\nCRITICAL: Output ONLY the transformed content. Do NOT repeat these instructions. Do NOT include the original prompt. Do NOT add explanations.';

            // F4: validate AI body output before trusting it as final content.
            // Sentinel extraction in reformatForGfm already gave us the body
            // substring between markers; this guards against the AI truncating
            // mid-fence / mid-table / mid-list inside that body, or hallucinating
            // a much shorter output than the input.
            const gfmValidation = this.gfmService.validateGfmOutput(
              bodyWithoutFrontmatter,
              reformatted
            );
            if (!gfmValidation.valid) {
              statusBarItem.setText('');
              const error = this.errorHandler.createGenerationError(
                `GFM reformat output failed validation: ${gfmValidation.reason}. ` +
                  'File not renamed and not published. Please retry.'
              );
              this.errorHandler.handleError(error);
              return {
                success: false,
                originalPath: file.path,
                error: error.message,
              };
            }
            if (gfmValidation.warning) {
              new Notice(
                `GFM reformat warning: ${gfmValidation.warning}`,
                5000
              );
            }

            // Deterministic layout repair: broken mermaid blocks would render
            // as an "Unable to render" error box on the Gist; unfenced ASCII
            // layout would collapse into one paragraph.
            let repairedLayout = repairGfmLayout(
              this.gfmService.postTransform(
                reformatted,
                this.settings.cleanQAPrefix,
                sentPrompt
              ),
              { placeholders: true }
            );
            // AI second opinion, only for blocks the deterministic validator
            // could not prove valid. Its answer goes back through the same
            // validator, so a bad repair cannot reach the Gist either.
            let aiRepaired = 0;
            if (repairedLayout.degradedBlocks.length > 0) {
              statusBarItem.setText('Repairing layout with AI...');
              const resolved = new Map<string, string>();
              for (const block of repairedLayout.degradedBlocks) {
                const candidate = await this.aiService.reformatForGfm(
                  block.source,
                  block.kind === 'diagram'
                    ? GFM_REPAIR_PROMPT
                    : GFM_LAYOUT_PROMPT
                );
                const fixed = !candidate
                  ? null
                  : block.kind === 'diagram'
                    ? acceptRepairedDiagram(candidate)
                    : acceptRepairedLayout(candidate, block.source);
                if (fixed) {
                  resolved.set(block.token, fixed);
                  aiRepaired++;
                } else {
                  resolved.set(block.token, block.fallback);
                }
              }
              repairedLayout = {
                ...repairedLayout,
                content: resolveDegradedBlocks(repairedLayout, resolved),
              };
            }
            const unresolvedDiagrams = repairedLayout.degraded - aiRepaired;
            if (unresolvedDiagrams > 0) {
              new Notice(
                `AI could not repair ${unresolvedDiagrams} layout/diagram block(s); they were kept as pasted text. Check the note before sharing.`,
                8000
              );
            }
            this.logger.debug(
              `Layout repair: ${repairedLayout.repaired} mermaid repaired, ${aiRepaired} AI-repaired, ${unresolvedDiagrams} degraded, ${repairedLayout.fenced} ASCII block(s) fenced`
            );
            finalContent = frontmatter
              ? `---\n${frontmatter}\n---\n${repairedLayout.content}`
              : repairedLayout.content;
          }
        }

        const { dir, ext } = path.parse(file.path);
        let candidatePath = normalizePath(`${dir}/${sanitizedTitle}${ext}`);
        let counter = 1;

        while (this.app.vault.getAbstractFileByPath(candidatePath)) {
          candidatePath = normalizePath(
            `${dir}/${sanitizedTitle} (${counter})${ext}`
          );
          counter++;
        }

        if (candidatePath !== file.path) {
          await this.app.fileManager.renameFile(file, candidatePath);

          // Update content if it was modified
          if (finalContent !== content) {
            // F5: snapshot original content before destructive modify.
            // Recovery path: rename <basename>.bak.<ts> back to <basename>.md
            // if the AI rewrite corrupted content. .bak files have no .md
            // suffix so Obsidian does not index them.
            snapPathForNotice = await this.snapshotBeforeModify(file, content);
            await this.app.vault.modify(
              this.app.vault.getAbstractFileByPath(candidatePath) as TFile,
              finalContent
            );
            if (snapPathForNotice) {
              this.logger.info(`Recovery snapshot written: ${snapPathForNotice}`);
            }
          }

          // Gist auto-share after rename
          const didGfmReformat =
            (this.settings.enableGfmReformatting || options?.forceGfm) &&
            finalContent !== content;
          const didGistShare =
            (this.settings.enableGistAutoShare || options?.forceGist) &&
            this.settings.githubPat;
          let gistUrlForNotice: string | undefined;

          if (didGistShare) {
            // Get existing gist_id from frontmatter if file was previously shared
            const existingGistId = this.getGistIdFromFrontmatter(finalContent);

            statusBarItem.setText('Publishing to Gist...');
            // Gist always receives body only — spec line 22 (2026-05-04):
            // "Gist content does NOT include frontmatter. Local file has frontmatter;
            // Gist contains only the markdown body." Applies to both create-new
            // (existingGistId undefined → POST) and update-existing (→ PATCH).
            const { body: gistBody } = this.extractFrontmatterAndBody(finalContent);

            const gistResult = await this.gistService.publishToGist(
              gistBody,
              sanitizedTitle + ext,
              existingGistId
            );

            if (gistResult.success) {
              // Sync gistFileMap when gist is created/updated
              this.settings.gistFileMap[gistResult.gistId!] = {
                filename: sanitizedTitle + ext,
                path: candidatePath,
              };
              await this.saveSettings();

              // If this was an update (existingGistId was present), clean up the old entry
              if (existingGistId && existingGistId !== gistResult.gistId) {
                delete this.settings.gistFileMap[existingGistId];
              }

              // Add frontmatter with gist_id, gist_url, and gist_filename
              const frontmatterContent = this.updateGistFrontmatter(
                finalContent,
                gistResult.gistId!,
                gistResult.gistUrl!,
                sanitizedTitle + ext
              );
              await this.app.vault.modify(
                this.app.vault.getAbstractFileByPath(candidatePath) as TFile,
                frontmatterContent
              );

              // Copy to clipboard
              const clipboardText = `${sanitizedTitle} | ${gistResult.gistUrl}`;
              navigator.clipboard.writeText(clipboardText);
              gistUrlForNotice = gistResult.gistUrl;
            } else {
              // ROLLBACK: Rename file back to original and restore original content
              new Notice(
                `Gist publish failed after 3 attempts. Rolling back file rename.`
              );
              await this.app.fileManager.renameFile(
                this.app.vault.getAbstractFileByPath(candidatePath) as TFile,
                file.path
              );
              // Also rollback the content - remove gist frontmatter that was added
              await this.app.vault.modify(file, content);
              // Return failure
              return {
                success: false,
                originalPath: file.path,
                error: gistResult.error,
              };
            }
          }

          // Build descriptive success notice
          let noticeParts: string[] = [];
          noticeParts.push(`Title: "${sanitizedTitle}"`);
          if (didGfmReformat) noticeParts.push('GFM reformatted');
          if (gistUrlForNotice) noticeParts.push('shared to Gist');
          let noticeSuffix = ' — copied to clipboard!';
          if (snapPathForNotice) {
            // Show only the basename, not the full vault-relative path
            const snapName = snapPathForNotice.split('/').pop() ?? snapPathForNotice;
            noticeSuffix += ` Recovery snapshot: ${snapName}`;
          }
          new Notice(`${noticeParts.join(' • ')}${noticeSuffix}`, 5000);
          this.logger.info(`File renamed: ${file.path} → ${candidatePath}`);
          return {
            success: true,
            originalPath: file.path,
            newPath: candidatePath,
          };
        } else {
          // Update content even if filename didn't change
          if (finalContent !== content) {
            // F5: same snapshot for the in-place modify path.
            snapPathForNotice = await this.snapshotBeforeModify(file, content);
            await this.app.vault.modify(file, finalContent);
            if (snapPathForNotice) {
              this.logger.info(`Recovery snapshot written: ${snapPathForNotice}`);
            }
          }

          new Notice(`Generated title is the same as the current one.`);
          this.logger.debug(
            `No rename needed for ${file.path}: title unchanged`
          );
          return { success: true, originalPath: file.path, newPath: file.path };
        }
      } else {
        const error = this.errorHandler.createGenerationError(
          'Title generation returned empty result'
        );
        this.errorHandler.handleError(error);
        return {
          success: false,
          originalPath: file.path,
          error: error.message,
        };
      }
    } catch (error) {
      this.errorHandler.handleError(error as Error, {
        context: 'process-single-file',
        file: file.path,
      });
      return {
        success: false,
        originalPath: file.path,
        error: (error as Error).message,
      };
    } finally {
      statusBarItem.remove();
    }
  }

  /**
   * Write a recovery snapshot of the original content before any destructive
   * modify. File is named `<basename>.bak.<timestamp>` (NO .md suffix) so
   * Obsidian does not index it as Markdown, but it remains on disk for manual
   * recovery via rename.
   *
   * Retention: overwrites any existing .bak.<ts> for this basenote. Keeps
   * only the most recent snapshot. Trade-off accepted: better than zero
   * recovery path; user can compare current vs .bak and rename to restore.
   *
   * Errors are swallowed (logged via this.logger). A failed snapshot must
   * not block the modify — the operation proceeds, just without recovery.
   */
  private async snapshotBeforeModify(
    file: TFile,
    content: string
  ): Promise<string | undefined> {
    try {
      const dir = file.parent?.path ?? '';
      const base = file.basename;
      const ts = new Date().toISOString().replace(/[:.]/g, '-');
      const bakName = `${base}.bak.${ts}`;
      const bakPath = normalizePath(dir ? `${dir}/${bakName}` : bakName);
      await this.app.vault.adapter.write(bakPath, content);
      return bakPath;
    } catch (err) {
      this.logger.warn('snapshotBeforeModify failed', { error: String(err) });
      return undefined;
    }
  }

  private getGistIdFromFrontmatter(content: string): string | undefined {
    const match = content.match(/^gist_id:\s*(.+)\s*$/m);
    if (match) {
      let id = match[1].trim();
      // Strip surrounding quotes if present
      if (
        (id.startsWith('"') && id.endsWith('"')) ||
        (id.startsWith("'") && id.endsWith("'"))
      ) {
        id = id.slice(1, -1);
      }
      return id;
    }
    return undefined;
  }

  private getGistUrlFromFrontmatter(content: string): string | undefined {
    const match = content.match(/^gist_url:\s*(.+)\s*$/m);
    if (match) {
      let url = match[1].trim();
      // Strip surrounding quotes if present
      if (
        (url.startsWith('"') && url.endsWith('"')) ||
        (url.startsWith("'") && url.endsWith("'"))
      ) {
        url = url.slice(1, -1);
      }
      return url;
    }
    return undefined;
  }

  private getGistFilenameFromFrontmatter(content: string): string | undefined {
    const match = content.match(/^gist_filename:\s*(.+)\s*$/m);
    if (match) {
      let filename = match[1].trim();
      // Strip surrounding quotes if present
      if (
        (filename.startsWith('"') && filename.endsWith('"')) ||
        (filename.startsWith("'") && filename.endsWith("'"))
      ) {
        filename = filename.slice(1, -1);
      }
      return filename;
    }
    return undefined;
  }

  private async copyTitleAndGistLink(file: TFile): Promise<void> {
    try {
      const content = await this.app.vault.cachedRead(file);
      const gistUrl = this.getGistUrlFromFrontmatter(content);

      if (!gistUrl) {
        new Notice(
          'No Gist link found in this file. Generate a title first to create a Gist.'
        );
        return;
      }

      // Extract title from filename (basename without extension)
      const title = file.basename;

      const clipboardText = `${title} | ${gistUrl}`;
      await navigator.clipboard.writeText(clipboardText);
      new Notice(`Copied: ${title} | ${gistUrl}`);
    } catch (error) {
      this.errorHandler.handleError(error as Error, {
        context: 'copy-title-gist-link',
        file: file.path,
      });
      new Notice('Failed to copy title and Gist link.');
    }
  }

  /**
   * Update an existing Gist with local file content.
   * No AI title generation, no rename, no GFM transformation.
   */
  private async updateGistForFile(file: TFile): Promise<void> {
    const statusBarItem = this.addStatusBarItem();
    try {
      const content = await this.app.vault.cachedRead(file);
      statusBarItem.setText('Updating Gist...');

      const gistId = this.getGistIdFromFrontmatter(content);
      const gistFilename = this.getGistFilenameFromFrontmatter(content);

      if (!gistId) {
        new Notice('No Gist found. Use "Rename & Share to Gist" first.');
        statusBarItem.remove();
        return;
      }

      // Use anchored split-style extraction so multi-line YAML values
      // (lists, nested objects, indented continuations) are not absorbed
      // into or truncated out of the body. parseFrontmatter()'s key-by-key
      // scan is the wrong tool here — we want body verbatim.
      const { body } = this.extractFrontmatterAndBody(content);

      // localBasename is what the Gist filename would be after rename, but
      // Update Gist preserves the existing Gist filename via skipFilenameRename.
      const localBasename = file.basename + '.' + file.extension;
      const newFilename = localBasename;

      const gistResult = await this.gistService.publishToGist(
        body,
        newFilename,
        gistId,
        { skipDescription: true, skipFilenameRename: true }
      );

      if (gistResult.success) {
        // Only rewrite local frontmatter if API response changed something.
        // Avoid touching the file when nothing actually moved — this is the
        // path that previously corrupted frontmatter on every Update.
        const existingUrl = this.getGistUrlFromFrontmatter(content);
        const urlChanged = !!gistResult.gistUrl && gistResult.gistUrl !== existingUrl;
        const filenameChanged = gistFilename !== newFilename;

        if (urlChanged || filenameChanged) {
          const { fm } = this.parseFrontmatter(content);
          fm.set('gist_url', gistResult.gistUrl!);
          fm.set('gist_filename', newFilename);
          const updatedContent = this.serializeFrontmatter(fm, body);
          await this.app.vault.modify(file, updatedContent);
        }

        new Notice(`Gist updated: ${gistResult.gistUrl}`, 5000);
      } else {
        new Notice(`Gist update failed: ${gistResult.error ?? 'Unknown error'}`, 7000);
      }
      statusBarItem.remove();
    } catch (error) {
      statusBarItem.remove();
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      new Notice(`Gist update failed: ${errorMessage}`, 7000);
      console.error('[Title Generator] Gist update error:', error);
    }
  }

  /**
   * Split YAML frontmatter from body. Frontmatter is detected only at the
   * very top of the file (anchored ^---\n), so a `---` separator that
   * appears later in the body is left untouched.
   */
  private splitFrontmatter(content: string): {
    frontmatter: string;
    body: string;
  } {
    const match = content.match(/^---\n([\s\S]*?)\n---\n?/);
    if (!match) return { frontmatter: '', body: content };
    return { frontmatter: match[1], body: content.slice(match[0].length) };
  }

  /**
   * Extract the frontmatter block and the body using a simple anchored regex.
   * Treats the frontmatter as opaque text — does NOT parse YAML fields.
   *
   * Use this for "send body only" flows: Gist update, Gist share body-only.
   * Distinct from parseFrontmatter() which builds a Map for round-trip editing.
   *
   * @returns frontmatter = raw YAML text between --- lines (empty if none),
   *          body = everything after closing ---,
   *          hasFrontmatter = whether the regex matched
   */
  private extractFrontmatterAndBody(content: string): {
    frontmatter: string;
    body: string;
    hasFrontmatter: boolean;
  } {
    const match = content.match(/^---\n([\s\S]*?)\n---\n?/);
    if (!match) return { frontmatter: '', body: content, hasFrontmatter: false };
    return {
      frontmatter: match[1],
      body: content.slice(match[0].length),
      hasFrontmatter: true,
    };
  }

  private parseFrontmatter(content: string): {
    fm: Map<string, string>;
    body: string;
    hasFrontmatter: boolean;
  } {
    if (!content.startsWith('---')) {
      return { fm: new Map(), body: content, hasFrontmatter: false };
    }
    const afterOpening = content.slice(3); // skip ---
    // Find closing --- that's on its own line (not inside body content)
    const closingMatch = afterOpening.match(/\n---/);
    if (!closingMatch) {
      return { fm: new Map(), body: content, hasFrontmatter: false };
    }
    const closingIndex = closingMatch.index!;
    const fmContent = afterOpening.slice(0, closingIndex);
    const body = afterOpening.slice(closingIndex + 4).replace(/^\n+/, ''); // skip \n--- and trim leading newlines
    const fm = new Map<string, string>();
    // Strict key pattern: a YAML frontmatter key must start at column 0 with
    // [A-Za-z0-9_-] followed by optional more word chars, then a colon. Any
    // line that does NOT match this pattern is treated as the start of body
    // content rather than a malformed frontmatter entry — this prevents the
    // parser from accidentally absorbing prose like "Dengan model saat ini..."
    // or table separators like `|: "--- | :--- | :--- |"` into the frontmatter
    // map when the original file has already been corrupted.
    const validKeyPattern = /^[A-Za-z0-9_-][A-Za-z0-9_.\- ]*:/;
    let truncatedAt = fmContent.length;
    for (const line of fmContent.split('\n')) {
      // Stop scanning as soon as we see a line that is clearly NOT a frontmatter
      // entry: empty lines are tolerated, but any non-empty line without a
      // valid `key:` shape means we've hit body content (likely due to a
      // previously corrupted state).
      if (line.trim() === '') continue;
      if (!validKeyPattern.test(line)) {
        truncatedAt = fmContent.indexOf(line);
        break;
      }
    }
    const validFmContent = truncatedAt === -1 ? fmContent : fmContent.slice(0, truncatedAt);
    const bodyCorrection = truncatedAt === -1 ? '' : fmContent.slice(truncatedAt);
    for (const line of validFmContent.split('\n')) {
      const colonIdx = line.indexOf(':');
      if (colonIdx > 0) {
        const key = line.slice(0, colonIdx).trim();
        let val = line.slice(colonIdx + 1).trim();
        // Strip surrounding quotes
        if (
          (val.startsWith('"') && val.endsWith('"')) ||
          (val.startsWith("'") && val.endsWith("'"))
        ) {
          val = val.slice(1, -1);
        }
        fm.set(key, val);
      }
    }
    const finalBody = bodyCorrection
      ? `${bodyCorrection}\n${body}`
      : body;
    if (bodyCorrection) {
      console.warn(
        '[Title Generator] Detected corrupted frontmatter: content between ' +
          'opening --- and the first valid key was treated as body, not ' +
          'frontmatter. If your file was previously corrupted, this may ' +
          'restore lost content. Please review the updated file.'
      );
    }
    return { fm, body: finalBody, hasFrontmatter: true };
  }

  private serializeFrontmatter(
    fm: Map<string, string>,
    body: string,
    existingYamlPrefix: string = ''
  ): string {
    // Build frontmatter string preserving insertion order
    const lines: string[] = [];
    fm.forEach((val, key) => {
      // Quote values that need it (contain special chars)
      const needsQuotes =
        val.includes(':') ||
        val.includes('#') ||
        val.includes('"') ||
        val.includes("'") ||
        val.startsWith(' ') ||
        val.endsWith(' ');
      lines.push(
        `${key}: ${needsQuotes ? `"${val.replace(/"/g, '\\"')}"` : val}`
      );
    });
    const fmStr = lines.join('\n');
    if (existingYamlPrefix !== '') {
      // yamlPrefix already includes trailing newline from updateGistFrontmatter construction,
      // so concatenate directly without adding extra newline
      return `${existingYamlPrefix}${fmStr}\n---\n${body}`;
    }
    return `---\n${fmStr}\n---\n${body}`;
  }

  private updateGistFrontmatter(
    content: string,
    gistId: string,
    gistUrl: string,
    gistFilename: string
  ): string {
    // Auto-normalize if multiple frontmatter blocks detected (corrupted state)
    // Match --- followed by content, then --- (with optional preceding newline)
    const blockCount = (content.match(/---[\s\S]*?---/g) || []).length;
    let workingContent = content;
    if (blockCount > 1) {
      workingContent = this.normalizeFrontmatter(content).content;
    }

    const { fm, body, hasFrontmatter } = this.parseFrontmatter(workingContent);
    fm.set('gist_id', gistId);
    fm.set('gist_url', gistUrl);
    fm.set('gist_filename', gistFilename);
    // Trim leading newlines from body to prevent blank line accumulation during updates.
    // The newline after closing --- is formatting, not content, so it should not be preserved.
    const trimmedBody = body.replace(/^\n+/, '');
    return this.serializeFrontmatter(fm, trimmedBody);
  }

  private normalizeFrontmatter(content: string): {
    content: string;
    normalized: boolean;
    blockCount: number;
  } {
    // Handle files with no frontmatter at all
    if (!content.startsWith('---')) {
      return { content, normalized: false, blockCount: 0 };
    }
    // Parse ALL frontmatter blocks using regex (finds every ---...--- pair)
    const fmBlockRegex = /---\n([\s\S]*?)\n---/g;
    const allEntries: Array<{ key: string; val: string }> = [];
    let lastEnd = 0;
    let match;
    let blockCount = 0;
    while ((match = fmBlockRegex.exec(content)) !== null) {
      blockCount++;
      const fmContent = match[1];
      for (const line of fmContent.split('\n')) {
        const colonIdx = line.indexOf(':');
        if (colonIdx > 0) {
          const key = line.slice(0, colonIdx).trim();
          let val = line.slice(colonIdx + 1).trim();
          // Strip surrounding quotes
          if (
            (val.startsWith('"') && val.endsWith('"')) ||
            (val.startsWith("'") && val.endsWith("'"))
          ) {
            val = val.slice(1, -1);
          }
          if (key) {
            allEntries.push({ key, val });
          }
        }
      }
      lastEnd = match.index + match[0].length;
    }
    // If no valid frontmatter blocks found or only 1 block, no normalization needed
    if (allEntries.length === 0 || blockCount <= 1) {
      return { content, normalized: false, blockCount };
    }
    // Rebuild: dedupe by key, preserving order (last value wins for duplicates)
    const fm = new Map<string, string>();
    for (const { key, val } of allEntries) {
      fm.set(key, val);
    }
    // Body is everything after the last frontmatter block
    const body = content.slice(lastEnd).trimStart();
    return {
      content: this.serializeFrontmatter(fm, body),
      normalized: true,
      blockCount,
    };
  }

  /**
   * Check if required API keys are present, prompt user if missing
   * @returns Promise<boolean> true if ready to proceed, false if cancelled/prompted
   */
  private async checkAndPromptForKeys(
    needsGist: boolean = false
  ): Promise<boolean> {
    const aiKeyMissing =
      !this.settings.openAiApiKey &&
      !this.settings.anthropicApiKey &&
      !this.settings.googleApiKey &&
      !this.settings.openRouterApiKey &&
      !this.settings.kimiApiKey &&
      !this.settings.minimaxApiKey &&
      !this.settings.zaiApiKey;
    const gistMissing = needsGist && !this.settings.githubPat;

    if (!aiKeyMissing && !gistMissing) {
      return true; // All keys present
    }

    return new Promise((resolve) => {
      const modal = new ApiKeyPromptModal(
        this.app,
        this,
        { needsGist },
        async (success) => {
          if (success) {
            await this.saveSettings();
            // Re-check after save
            const aiKeyNow =
              this.settings.openAiApiKey ||
              this.settings.anthropicApiKey ||
              this.settings.googleApiKey ||
              this.settings.openRouterApiKey ||
              this.settings.kimiApiKey ||
              this.settings.minimaxApiKey ||
              this.settings.zaiApiKey;
            const gistOkNow = !needsGist || !!this.settings.githubPat;
            resolve(!!aiKeyNow && gistOkNow);
          } else {
            resolve(false);
          }
        }
      );
      modal.open();
    });
  }
}

/**
 * Modal for prompting user to enter API keys when missing
 */
class ApiKeyPromptModal extends Modal {
  private plugin: TitleGeneratorPlugin;
  private needsGist: boolean;
  private onComplete: (success: boolean) => void;
  private updateInputVisibility: () => void = () => {};

  constructor(
    app: App,
    plugin: TitleGeneratorPlugin,
    options: { needsGist: boolean },
    onComplete: (success: boolean) => void
  ) {
    super(app);
    this.plugin = plugin;
    this.needsGist = options.needsGist;
    this.onComplete = onComplete;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.setText('API Keys Required');

    // AI Provider selection
    new Setting(contentEl)
      .setName('AI Provider')
      .setDesc('Select your AI provider')
      .addDropdown((dropdown) => {
        dropdown
          .addOption('openai', 'OpenAI')
          .addOption('anthropic', 'Anthropic')
          .addOption('google', 'Google Gemini')
          .addOption('openrouter', 'OpenRouter')
          .addOption('kimi', 'Kimi')
          .addOption('minimax', 'MiniMax')
          .addOption('zai', 'Z.AI GLM')
          .setValue(this.plugin.settings.aiProvider)
          .onChange((value) => {
            this.plugin.settings.aiProvider = value as any;
            this.updateInputVisibility();
          });
      });

    // OpenAI API Key
    const openaiSetting = new Setting(contentEl)
      .setName('OpenAI API Key')
      .setDesc('Required for OpenAI models')
      .addText((text) => {
        text.inputEl.type = 'password';
        text.inputEl.placeholder = 'sk-...';
        text.setValue(this.plugin.settings.openAiApiKey);
        text.onChange((value) => {
          this.plugin.settings.openAiApiKey = value;
        });
      });

    // Anthropic API Key
    const anthropicSetting = new Setting(contentEl)
      .setName('Anthropic API Key')
      .setDesc('Required for Claude models')
      .addText((text) => {
        text.inputEl.type = 'password';
        text.inputEl.placeholder = 'sk-ant-...';
        text.setValue(this.plugin.settings.anthropicApiKey);
        text.onChange((value) => {
          this.plugin.settings.anthropicApiKey = value;
        });
      });

    // Google API Key
    const googleSetting = new Setting(contentEl)
      .setName('Google API Key')
      .setDesc('Required for Gemini models')
      .addText((text) => {
        text.inputEl.type = 'password';
        text.inputEl.placeholder = 'AI...';
        text.setValue(this.plugin.settings.googleApiKey);
        text.onChange((value) => {
          this.plugin.settings.googleApiKey = value;
        });
      });

    // OpenRouter API Key
    const openrouterSetting = new Setting(contentEl)
      .setName('OpenRouter API Key')
      .setDesc('Required for OpenRouter models')
      .addText((text) => {
        text.inputEl.type = 'password';
        text.inputEl.placeholder = 'sk-...';
        text.setValue(this.plugin.settings.openRouterApiKey);
        text.onChange((value) => {
          this.plugin.settings.openRouterApiKey = value;
        });
      });

    // Kimi API Key
    const kimiSetting = new Setting(contentEl)
      .setName('Kimi API Key')
      .setDesc('Required for Kimi models')
      .addText((text) => {
        text.inputEl.type = 'password';
        text.inputEl.placeholder = 'sk-...';
        text.setValue(this.plugin.settings.kimiApiKey);
        text.onChange((value) => {
          this.plugin.settings.kimiApiKey = value;
        });
      });

    // MiniMax API Key
    const minimaxSetting = new Setting(contentEl)
      .setName('MiniMax API Key')
      .setDesc('Token/M Plan Subscription Key')
      .addText((text) => {
        text.inputEl.type = 'password';
        text.inputEl.placeholder = 'sk-...';
        text.setValue(this.plugin.settings.minimaxApiKey);
        text.onChange((value) => {
          this.plugin.settings.minimaxApiKey = value;
        });
      });

    // Z.AI GLM API Key
    const zaiSetting = new Setting(contentEl)
      .setName('Z.AI GLM API Key')
      .setDesc('GLM Coding Plan key')
      .addText((text) => {
        text.inputEl.type = 'password';
        text.inputEl.placeholder = 'sk-...';
        text.setValue(this.plugin.settings.zaiApiKey);
        text.onChange((value) => {
          this.plugin.settings.zaiApiKey = value;
        });
      });

    // GitHub PAT (only if needed)
    let gistSetting: Setting | null = null;
    if (this.needsGist) {
      gistSetting = new Setting(contentEl)
        .setName('GitHub Personal Access Token')
        .setDesc('Required for Gist publishing')
        .addText((text) => {
          text.inputEl.type = 'password';
          text.inputEl.placeholder = 'ghp_...';
          text.setValue(this.plugin.settings.githubPat);
          text.onChange((value) => {
            this.plugin.settings.githubPat = value;
          });
        });
    }

    // Helper to show/hide based on provider
    this.updateInputVisibility = () => {
      const provider = this.plugin.settings.aiProvider;
      openaiSetting.settingEl.style.display =
        provider === 'openai' ? '' : 'none';
      anthropicSetting.settingEl.style.display =
        provider === 'anthropic' ? '' : 'none';
      googleSetting.settingEl.style.display =
        provider === 'google' ? '' : 'none';
      openrouterSetting.settingEl.style.display =
        provider === 'openrouter' ? '' : 'none';
      kimiSetting.settingEl.style.display = provider === 'kimi' ? '' : 'none';
      minimaxSetting.settingEl.style.display =
        provider === 'minimax' ? '' : 'none';
      zaiSetting.settingEl.style.display = provider === 'zai' ? '' : 'none';
    };
    this.updateInputVisibility();

    // Buttons
    new Setting(contentEl)
      .addButton((btn) => {
        btn.setButtonText('Cancel');
        btn.onClick(() => {
          this.close();
          this.onComplete(false);
        });
      })
      .addButton((btn) => {
        btn.setButtonText('Save & Continue');
        btn.setCta();
        btn.onClick(() => {
          // Validate at least one AI key is set
          const hasAiKey = !!(
            this.plugin.settings.openAiApiKey ||
            this.plugin.settings.anthropicApiKey ||
            this.plugin.settings.googleApiKey ||
            this.plugin.settings.openRouterApiKey ||
            this.plugin.settings.kimiApiKey ||
            this.plugin.settings.minimaxApiKey ||
            this.plugin.settings.zaiApiKey
          );
          if (!hasAiKey) {
            new Notice('Please enter at least one AI API key');
            return;
          }
          if (this.needsGist && !this.plugin.settings.githubPat) {
            new Notice('Please enter a GitHub Personal Access Token');
            return;
          }
          this.close();
          this.onComplete(true);
        });
      });
  }

  onClose() {
    const { contentEl } = this;
    contentEl.empty();
  }
}
