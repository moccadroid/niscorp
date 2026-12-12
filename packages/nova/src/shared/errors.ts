import type { z } from 'zod';

export const ErrorCodes = {
  render: 'RENDER_ERROR',
  componentNotFound: 'COMPONENT_NOT_FOUND',
  layoutRefNotFound: 'LAYOUT_REF_NOT_FOUND',
  definitionValidation: 'DEFINITION_VALIDATION_ERROR',
  unknownAction: 'UNKNOWN_ACTION',
  unknownFragment: 'UNKNOWN_FRAGMENT',
  unknownFunction: 'UNKNOWN_FUNCTION',
  shellDisposed: 'SHELL_DISPOSED',
  lifecycle: 'LIFECYCLE_ERROR',
  mutation: 'MUTATION_ERROR',
  runaway: 'RUNAWAY_CHAIN',
  endpointFailed: 'ENDPOINT_FAILED',
  handlerFailed: 'HANDLER_FAILED',
} as const;

export type ErrorCode = (typeof ErrorCodes)[keyof typeof ErrorCodes];

export type NovaErrorContext = Record<string, unknown>;

export class NovaError extends Error {
  readonly code: ErrorCode;
  readonly context: NovaErrorContext | undefined;

  constructor(
    code: ErrorCode,
    message: string,
    context?: NovaErrorContext,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'NovaError';
    this.code = code;
    this.context = context;
  }
}

export class RenderError extends NovaError {
  constructor(message: string, context?: NovaErrorContext, options?: { cause?: unknown }) {
    super(ErrorCodes.render, message, context, options);
    this.name = 'RenderError';
  }
}

export type ComponentNotFoundContext = NovaErrorContext & { name: string };

export class ComponentNotFoundError extends NovaError {
  constructor(
    message: string,
    context: ComponentNotFoundContext,
    options?: { cause?: unknown },
  ) {
    super(ErrorCodes.componentNotFound, message, context, options);
    this.name = 'ComponentNotFoundError';
  }
}

export type LayoutRefNotFoundContext = NovaErrorContext & { ref: string };

export class LayoutRefNotFoundError extends NovaError {
  constructor(
    message: string,
    context: LayoutRefNotFoundContext,
    options?: { cause?: unknown },
  ) {
    super(ErrorCodes.layoutRefNotFound, message, context, options);
    this.name = 'LayoutRefNotFoundError';
  }
}

export type DefinitionValidationFailure = {
  id: string;
  issues: z.core.$ZodIssue[];
};

export type DefinitionValidationContext = NovaErrorContext & {
  failures: DefinitionValidationFailure[];
};

export class DefinitionValidationError extends NovaError {
  constructor(
    message: string,
    context: DefinitionValidationContext,
    options?: { cause?: unknown },
  ) {
    super(ErrorCodes.definitionValidation, message, context, options);
    this.name = 'DefinitionValidationError';
  }
}

export type UnknownActionContext = NovaErrorContext & { actionId: string };

export class UnknownActionError extends NovaError {
  constructor(
    message: string,
    context: UnknownActionContext,
    options?: { cause?: unknown },
  ) {
    super(ErrorCodes.unknownAction, message, context, options);
    this.name = 'UnknownActionError';
  }
}

export type UnknownFragmentContext = NovaErrorContext & { fragmentId: string };

export class UnknownFragmentError extends NovaError {
  constructor(
    message: string,
    context: UnknownFragmentContext,
    options?: { cause?: unknown },
  ) {
    super(ErrorCodes.unknownFragment, message, context, options);
    this.name = 'UnknownFragmentError';
  }
}

export class ShellDisposedError extends NovaError {
  constructor(message: string, context?: NovaErrorContext, options?: { cause?: unknown }) {
    super(ErrorCodes.shellDisposed, message, context, options);
    this.name = 'ShellDisposedError';
  }
}

export type UnknownFunctionContext = NovaErrorContext & { name: string };

export class UnknownFunctionError extends NovaError {
  constructor(name: string, options?: { cause?: unknown }) {
    super(
      ErrorCodes.unknownFunction,
      `Unknown function: "${name}". Is it registered in shell config's \`functions\` map?`,
      { name },
      options,
    );
    this.name = 'UnknownFunctionError';
  }
}

export type LifecycleHook = 'mount' | 'unmount' | 'suspend' | 'resume';

export type LifecycleErrorContext = NovaErrorContext & {
  hook?: LifecycleHook;
  instanceId?: string;
  actionId?: string;
  endpoint?: string;
  status?: number;
};

export class LifecycleError extends NovaError {
  constructor(
    message: string,
    context?: LifecycleErrorContext,
    options?: { cause?: unknown },
  ) {
    super(ErrorCodes.lifecycle, message, context, options);
    this.name = 'LifecycleError';
  }
}

export type MutationErrorContext = NovaErrorContext & {
  op: string;
  path: string;
  reason: 'missing' | 'wrong-type';
};

export class MutationError extends NovaError {
  constructor(
    message: string,
    context: MutationErrorContext,
    options?: { cause?: unknown },
  ) {
    super(ErrorCodes.mutation, message, context, options);
    this.name = 'MutationError';
  }
}

export const toHandlerFailed = (err: unknown): NovaError =>
  new NovaError(ErrorCodes.handlerFailed, err instanceof Error ? err.message : String(err), {}, { cause: err });

// A report never changes what runs: what an `onError` throws goes no further.
export const reportWithoutThrowing = (onError: (error: NovaError) => void, error: NovaError): void => {
  try {
    onError(error);
  } catch {}
};
