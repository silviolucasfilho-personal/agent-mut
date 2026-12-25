export function parseDocument(source: string): Array<{ type: 'heading' | 'paragraph' | 'literal' | 'code' | 'quote' | 'table' | 'list' }>;

export function documentHtml(source: string): string;

export function documentMarkdown(source: string): string;
