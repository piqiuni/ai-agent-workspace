import type { MobileProtocolClient } from '../../transport/e2eeContracts';
import {
  assertOperationId,
  findSupportedMethod,
} from './connectionControllerSupport';
import { GatewaySourceError } from './gatewaySource';
import type { ProtocolCapabilityView } from './types';

export async function requestGatewayOperation(input: {
  readonly protocol: MobileProtocolClient;
  readonly capabilities: readonly ProtocolCapabilityView[];
  readonly method: string;
  readonly params: Readonly<Record<string, unknown>>;
  readonly options?: { readonly operationId?: string };
  readonly observeError: (error: unknown) => void;
}): Promise<unknown> {
  const descriptor = findSupportedMethod(input.capabilities, input.method);
  if (!descriptor || descriptor.safety === 'stream') {
    throw new GatewaySourceError({
      code: 'unsupported-method',
      safeToRetrySameOperation: false,
      protocolCode: descriptor ? 'method_is_stream' : 'unsupported_capability',
    });
  }
  if (descriptor.safety === 'operation') {
    assertOperationId(input.options?.operationId);
  }
  try {
    return await input.protocol.request(
      input.method,
      input.params,
      input.options,
    );
  } catch (error) {
    input.observeError(error);
    throw error;
  }
}

export async function sendGatewayBinaryFrame(input: {
  readonly protocol: MobileProtocolClient;
  readonly capabilities: readonly ProtocolCapabilityView[];
  readonly payload: Uint8Array;
  readonly observeError: (error: unknown) => void;
}): Promise<void> {
  const descriptor = findSupportedMethod(
    input.capabilities,
    'attachments.upload.begin',
  );
  if (!descriptor || descriptor.safety !== 'operation') {
    throw new GatewaySourceError({
      code: 'unsupported-method',
      safeToRetrySameOperation: false,
      protocolCode: 'unsupported_capability',
    });
  }
  try {
    await input.protocol.sendBinary(input.payload);
  } catch (error) {
    input.observeError(error);
    throw error;
  }
}
