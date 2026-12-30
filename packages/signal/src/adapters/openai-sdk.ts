import type { EmbedRequest, EmbedResponse } from '../types';
import { SignalError, ErrorCode } from '../errors';
import { loadSdkFn, type SdkConfig } from '../utils/sdk-loader';

export type OpenAISdkConfig = SdkConfig;

type OpenAIEmbeddingResponse = {
  data?: Array<{ embedding: number[]; index: number }>;
  usage?: { prompt_tokens?: number; total_tokens?: number };
};

type RequestOptions = { signal?: AbortSignal };

type EmbedCreateFn = (params: Record<string, unknown>, options?: RequestOptions) => Promise<OpenAIEmbeddingResponse>;

export const loadOpenAIFn = <T>(
  config: OpenAISdkConfig,
  path: readonly string[],
  missing: { message: string; code: ErrorCode },
  strictClient: boolean,
): Promise<T> => loadSdkFn<T>('openai', config, path, missing, strictClient);

const loadEmbedCreateFn = (config: OpenAISdkConfig): Promise<EmbedCreateFn> =>
  loadOpenAIFn(
    config,
    ['embeddings', 'create'],
    { message: 'Embedding is not supported by this provider or SDK', code: ErrorCode.PROVIDER_ERROR },
    false,
  );

export const createEmbed = (
  config: OpenAISdkConfig,
): ((request: EmbedRequest, options?: RequestOptions) => Promise<EmbedResponse>) => {
  let cachedEmbedCreate: EmbedCreateFn | undefined;

  return async (request, options) => {
    if (!cachedEmbedCreate) cachedEmbedCreate = await loadEmbedCreateFn(config);

    const params: Record<string, unknown> = {
      model: request.model,
      input: request.input,
    };
    if (request.dimensions !== undefined) params['dimensions'] = request.dimensions;

    let response: OpenAIEmbeddingResponse;
    try {
      response = await cachedEmbedCreate(params, options);
    } catch (error) {
      throw new SignalError(
        `Embedding error: ${error instanceof Error ? error.message : String(error)}`,
        ErrorCode.PROVIDER_ERROR,
        { raw: error },
      );
    }

    const embeddings = (response.data ?? [])
      .sort((a, b) => a.index - b.index)
      .map(d => d.embedding);

    return {
      embeddings,
      usage: {
        inputTokens: response.usage?.prompt_tokens ?? 0,
        totalTokens: response.usage?.total_tokens ?? 0,
      },
    };
  };
};
