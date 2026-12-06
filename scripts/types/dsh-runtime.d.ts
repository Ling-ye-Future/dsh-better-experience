// Minimal contract consumed by the shared host. The module is supplied by DSH, not npm here.
declare module '@deepseek-ai/dsh-llm' {
  export function createUserMessage(input: {
    content: unknown[];
    source: { kind: 'user' };
  }): { id: string; role: 'user'; content: unknown[]; source: { kind: 'user' } };
}
