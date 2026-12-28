export declare const SCREEN_ONLY: string;
export declare const ANSWERING: string;
export declare const STOPPED: string;
export declare const NO_CONVERSATIONS: string;
export declare const DELETE_QUESTION: string;

export interface ProposalView {
  proposal: number;
  title: string;
  body: string;
  apply: string | null;
  link: { kind: 'spec' | 'agent'; id: string; label: string } | null;
  state: string;
}

export interface MessageView {
  index: number;
  author: string;
  time: string;
  plain: string;
  markdown: string;
  about: string;
  read: string;
  opened: { id: string; label: string; note: string } | null;
  proposals: ProposalView[];
}

export declare function chatView(data: any): {
  current: string;
  messages: MessageView[];
  answering: string;
  stop: boolean;
  notice: string;
  retry: boolean;
  queued: string[];
  suggestions: string[];
  idea: { text: string; fill: string } | null;
  savedScreens: Array<{ id: string; label: string }>;
  about: string;
  history: Array<{ id: string; label: string }>;
};
export declare function chatRequest(text: string, spec: string, from?: string): { name: 'chat.send'; context: { text: string; from?: string; spec?: string }; host: true };
export declare function clearsDraft(accepted: boolean, sent: string, draft: string): boolean;
