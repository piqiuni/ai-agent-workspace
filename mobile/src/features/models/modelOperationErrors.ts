export class ModelOperationRejectedError extends Error {
  readonly operationState = 'rejected' as const;

  constructor(readonly errorCode: string) {
    super('model_operation_rejected');
    this.name = 'ModelOperationRejectedError';
  }
}

export function isModelOperationRejectedError(
  value: unknown,
): value is ModelOperationRejectedError {
  return value instanceof ModelOperationRejectedError;
}
