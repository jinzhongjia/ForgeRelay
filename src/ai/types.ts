// DeviceClassifier interface (implementation plan §2). T3 implements it
// over Workers AI (src/ai/classifier.ts); tests use the fake in
// test/helpers.ts.

export interface ClassifyInput {
  repo: string;
  eventType: string;
  title: string;
  body: string;
  labels: string[];
  files: string[];
  candidates: Array<{ name: string; profile: string; queueDepth: number }>;
}

export interface ClassifyResult {
  device: string; // candidate name or "unsure"
  confidence: number;
  reason: string;
  model: string;
}

export interface DeviceClassifier {
  classify(input: ClassifyInput): Promise<ClassifyResult>;
}
