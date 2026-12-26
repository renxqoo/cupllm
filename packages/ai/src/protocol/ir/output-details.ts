export type LogprobCandidate = { token: string; logprob: number; bytes?: number[] | undefined };

export type TokenLogprob = LogprobCandidate & { top: LogprobCandidate[] };

export type CodeRun = {
  id: string;
  language: "python" | "other";
  code: string;
  output?: string;
  failed?: true;
};

export type GeneratedFile = { id: string; container: string; name: string };

export type GeneratedImage = { mime: string; data: string };

export type GeneratedAudio = { mime: string; data: string };
