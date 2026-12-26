import { describe, expect, it } from 'vitest';
import {
  summaryPrompt,
  summaryRepairPrompt,
  type SummaryPromptInput,
  type SummaryRepairPromptInput,
} from '../../../infra/pagesummary/buildSummaryRepairPrompt.js';

describe('summaryPrompt.build', () => {
  it('builds prompt with maxSentences', () => {
    const prompt = summaryPrompt.build({ maxSentences: 10, maxReadingMinutes: 2 });
    expect(prompt).toContain('Maximum 10 sentences');
    expect(prompt).toContain('Maximum 400 words');
  });

  it('builds prompt with maxReadingMinutes', () => {
    const prompt = summaryPrompt.build({ maxSentences: 20, maxReadingMinutes: 5 });
    expect(prompt).toContain('Maximum 20 sentences');
    expect(prompt).toContain('Maximum 1000 words');
  });

  it('includes word calculation (200 words per minute)', () => {
    const prompt = summaryPrompt.build({ maxSentences: 15, maxReadingMinutes: 3 });
    expect(prompt).toContain('Maximum 15 sentences');
    expect(prompt).toContain('Maximum 600 words');
  });

  it('includes all required requirements', () => {
    const prompt = summaryPrompt.build({ maxSentences: 20, maxReadingMinutes: 3 });
    expect(prompt).toContain('Extract all relevant points');
    expect(prompt).toContain('Focus on key information');
    expect(prompt).toContain('Use clear, concise language');
    expect(prompt).toContain('Do not include any meta-commentary');
  });

  it('includes structured sections with ## headers', () => {
    const prompt = summaryPrompt.build({ maxSentences: 20, maxReadingMinutes: 3 });
    expect(prompt).toContain('## Your Task');
    expect(prompt).toContain('## REQUIREMENTS');
    expect(prompt).toContain('## OUTPUT FORMAT');
  });

  it('includes explicit no-JSON instruction in output format', () => {
    const prompt = summaryPrompt.build({ maxSentences: 20, maxReadingMinutes: 3 });
    expect(prompt).toContain('NO JSON format');
    expect(prompt).toContain('NO markdown code blocks');
  });

  it('includes content focus instruction', () => {
    const prompt = summaryPrompt.build({ maxSentences: 20, maxReadingMinutes: 3 });
    expect(prompt).toContain('Focus on the SPECIFIC CONTENT');
  });

  it('includes platform ignore instruction', () => {
    const prompt = summaryPrompt.build({ maxSentences: 20, maxReadingMinutes: 3 });
    expect(prompt).toContain('Do NOT describe what the platform is');
  });

  it('includes metadata avoidance instruction', () => {
    const prompt = summaryPrompt.build({ maxSentences: 20, maxReadingMinutes: 3 });
    expect(prompt).toContain('Do NOT include platform structural information');
  });

  it('includes CONTENT FOCUS section header', () => {
    const prompt = summaryPrompt.build({ maxSentences: 20, maxReadingMinutes: 3 });
    expect(prompt).toContain('## CONTENT FOCUS');
  });
});

describe('summaryPrompt (PromptBuilder)', () => {
  it('has name and description', () => {
    expect(summaryPrompt.name).toBe('page-summary-generation');
    expect(summaryPrompt.description).toBe(
      'Generates concise prose summaries from web page content'
    );
  });

  it('supports custom wordsPerMinute dependency', () => {
    const input: SummaryPromptInput = { maxSentences: 10, maxReadingMinutes: 2 };
    const prompt = summaryPrompt.build(input, { wordsPerMinute: 250 });

    expect(prompt).toContain('Maximum 500 words'); // 2 * 250
  });

  it('uses default wordsPerMinute when not provided', () => {
    const input: SummaryPromptInput = { maxSentences: 10, maxReadingMinutes: 2 };
    const prompt = summaryPrompt.build(input);

    expect(prompt).toContain('Maximum 400 words'); // 2 * 200
  });

  it('includes content focus instructions via PromptBuilder', () => {
    const input: SummaryPromptInput = { maxSentences: 10, maxReadingMinutes: 2 };
    const prompt = summaryPrompt.build(input);

    expect(prompt).toContain('## CONTENT FOCUS');
    expect(prompt).toContain('Focus on the SPECIFIC CONTENT');
    expect(prompt).toContain('Do NOT describe what the platform is');
  });

  it('includes main-content selection rules and metadata hints when provided', () => {
    const input: SummaryPromptInput = {
      url: 'https://www.linkedin.com/jobs/view/123',
      title: 'SEEKR hiring AI Engineer in London Area, United Kingdom',
      description: 'AI Engineer role focused on applied AI systems in London.',
      maxSentences: 10,
      maxReadingMinutes: 2,
    };
    const prompt = summaryPrompt.build(input);

    expect(prompt).toContain('## MAIN CONTENT SELECTION');
    expect(prompt).toContain('Do NOT assume the first paragraphs are the main content');
    expect(prompt).toContain('cookie/privacy banners');
    expect(prompt).toContain('URL: https://www.linkedin.com/jobs/view/123');
    expect(prompt).toContain('Title hint: SEEKR hiring AI Engineer in London Area, United Kingdom');
    expect(prompt).toContain(
      'Description hint: AI Engineer role focused on applied AI systems in London.'
    );
  });
});

describe('summaryRepairPrompt.build', () => {
  it('includes error message in prompt', () => {
    const prompt = summaryRepairPrompt.build({
      originalContent: 'content',
      invalidResponse: 'invalid response',
      errorMessage: 'JSON format error',
    });
    expect(prompt).toContain('## ERROR');
    expect(prompt).toContain('JSON format error');
  });

  it('includes original truncated content', () => {
    const longContent = 'A'.repeat(6000);
    const prompt = summaryRepairPrompt.build({
      originalContent: longContent,
      invalidResponse: 'invalid',
      errorMessage: 'error',
    });

    expect(prompt).toContain('...');
    // Should truncate to 5000 chars
    const contentMatch = prompt.match(/A{5000}/);
    expect(contentMatch).toBeTruthy();
    expect(prompt).not.toContain('A'.repeat(5001));
  });

  it('does not truncate short content', () => {
    const shortContent = 'Short content';
    const prompt = summaryRepairPrompt.build({
      originalContent: shortContent,
      invalidResponse: 'invalid',
      errorMessage: 'error',
    });

    expect(prompt).toContain('Short content');
    expect(prompt).not.toContain('...');
  });

  it('truncates invalidResponse at 1000 chars', () => {
    const longInvalid = 'X'.repeat(2000);
    const prompt = summaryRepairPrompt.build({
      originalContent: 'content',
      invalidResponse: longInvalid,
      errorMessage: 'error',
    });

    expect(prompt).toContain('...');
    // Should truncate invalid response
    const match = prompt.match(/X{1000}/);
    expect(match).toBeTruthy();
    expect(prompt).not.toContain('X'.repeat(1001));
  });

  it('includes structured sections', () => {
    const prompt = summaryRepairPrompt.build({
      originalContent: 'content',
      invalidResponse: 'invalid',
      errorMessage: 'error',
    });

    expect(prompt).toContain('## Your Task');
    expect(prompt).toContain('## ERROR');
    expect(prompt).toContain('## INVALID RESPONSE');
    expect(prompt).toContain('## REQUIREMENTS');
    expect(prompt).toContain('## OUTPUT FORMAT');
  });

  it('includes content focus requirements', () => {
    const prompt = summaryRepairPrompt.build({
      originalContent: 'content',
      invalidResponse: 'invalid',
      errorMessage: 'error',
    });

    expect(prompt).toContain('Focus on the SPECIFIC CONTENT');
    expect(prompt).toContain('Do NOT describe what the platform is');
  });

  it('includes invalid response snippet', () => {
    const invalid = '[{"json": "format"}]';
    const prompt = summaryRepairPrompt.build({
      originalContent: 'content',
      invalidResponse: invalid,
      errorMessage: 'error',
    });

    expect(prompt).toContain('## INVALID RESPONSE');
    expect(prompt).toContain(invalid);
  });
});

describe('summaryRepairPrompt (PromptBuilder)', () => {
  it('has name and description', () => {
    expect(summaryRepairPrompt.name).toBe('page-summary-repair');
    expect(summaryRepairPrompt.description).toBe(
      'Requests LLM to fix invalid summary response format'
    );
  });

  it('supports custom contentMaxLength dependency', () => {
    const longContent = 'A'.repeat(6000);
    const input: SummaryRepairPromptInput = {
      originalContent: longContent,
      invalidResponse: 'bad',
      errorMessage: 'error',
    };
    const prompt = summaryRepairPrompt.build(input, { contentMaxLength: 1000 });

    const match = prompt.match(/A{1000}/);
    expect(match).toBeTruthy();
  });

  it('supports custom invalidResponseMaxLength dependency', () => {
    const longInvalid = 'X'.repeat(2000);
    const input: SummaryRepairPromptInput = {
      originalContent: 'content',
      invalidResponse: longInvalid,
      errorMessage: 'error',
    };
    const prompt = summaryRepairPrompt.build(input, { invalidResponseMaxLength: 500 });

    const match = prompt.match(/X{500}/);
    expect(match).toBeTruthy();
  });

  it('supports custom maxSentences and maxWords dependencies', () => {
    const input: SummaryRepairPromptInput = {
      originalContent: 'content',
      invalidResponse: 'bad',
      errorMessage: 'error',
    };
    const prompt = summaryRepairPrompt.build(input, { maxSentences: 5, maxWords: 200 });

    expect(prompt).toContain('Maximum 5 sentences');
    expect(prompt).toContain('Maximum 200 words');
  });
});
