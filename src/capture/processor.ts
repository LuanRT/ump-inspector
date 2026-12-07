import { CompositeBuffer, UmpReader } from 'googlevideo/ump';
import { concatenateChunks, u8ToBase64 } from 'googlevideo/utils';

import {
  FormatInitializationMetadata,
  FormatSelectionConfig,
  SabrLiveMetadata,
  MediaHeader,
  NextRequestPolicy,
  OnesieHeader,
  OnesieRequest,
  PlaybackStartPolicy,
  ReloadPlaybackContext,
  RequestCancellationPolicy,
  RequestIdentifier,
  SabrError,
  SabrContextUpdate,
  SabrContextSendingPolicy,
  SabrRedirect,
  SabrSeek,
  SnackbarMessage,
  StreamProtectionStatus,
  UMPPartId,
  VideoPlaybackAbrRequest,
  CuepointList
} from 'googlevideo/protos';

import type { UmpTracePart, Segment } from '../types';
import { sendCommand } from '../bridge';
import { sanitizeJson } from '../helpers';

type UmpPartHandler = (data: CompositeBuffer) => unknown;

const umpPartHandlers = new Map<UMPPartId, UmpPartHandler>([
  [UMPPartId.FORMAT_INITIALIZATION_METADATA, (data) => FormatInitializationMetadata.decode(concatenateChunks(data.chunks))],
  [UMPPartId.NEXT_REQUEST_POLICY, (data) => NextRequestPolicy.decode(concatenateChunks(data.chunks))],
  [UMPPartId.SABR_ERROR, (data) => SabrError.decode(concatenateChunks(data.chunks))],
  [UMPPartId.SABR_REDIRECT, (data) => SabrRedirect.decode(concatenateChunks(data.chunks))],
  [UMPPartId.SABR_SEEK, (data) => SabrSeek.decode(concatenateChunks(data.chunks))],
  [UMPPartId.SABR_CONTEXT_UPDATE, (data) => SabrContextUpdate.decode(concatenateChunks(data.chunks))],
  [UMPPartId.SABR_CONTEXT_SENDING_POLICY, (data) => SabrContextSendingPolicy.decode(concatenateChunks(data.chunks))],
  [UMPPartId.STREAM_PROTECTION_STATUS, (data) => StreamProtectionStatus.decode(concatenateChunks(data.chunks))],
  [UMPPartId.RELOAD_PLAYER_RESPONSE, (data) => ReloadPlaybackContext.decode(concatenateChunks(data.chunks))],
  [UMPPartId.MEDIA_HEADER, (data) => MediaHeader.decode(concatenateChunks(data.chunks))],
  [UMPPartId.MEDIA, (data) => ({ headerId: data.getUint8(0), size: Math.max(0, data.getLength() - 1) })],
  [UMPPartId.MEDIA_END, (data) => ({ headerId: data.getUint8(0) })],
  [UMPPartId.PLAYBACK_START_POLICY, (data) => PlaybackStartPolicy.decode(concatenateChunks(data.chunks))],
  [UMPPartId.REQUEST_CANCELLATION_POLICY, (data) => RequestCancellationPolicy.decode(concatenateChunks(data.chunks))],
  [UMPPartId.REQUEST_IDENTIFIER, (data) => RequestIdentifier.decode(concatenateChunks(data.chunks))],
  [UMPPartId.ONESIE_HEADER, (data) => OnesieHeader.decode(concatenateChunks(data.chunks))],
  [UMPPartId.ONESIE_DATA, (data) => ({ size: data.getLength() })],
  [UMPPartId.ONESIE_ENCRYPTED_MEDIA, (data) => ({ size: data.getLength() })],
  [UMPPartId.SNACKBAR_MESSAGE, (data) => SnackbarMessage.decode(concatenateChunks(data.chunks))],
  [UMPPartId.FORMAT_SELECTION_CONFIG, (data) => FormatSelectionConfig.decode(concatenateChunks(data.chunks))],
  [UMPPartId.LIVE_METADATA, (data) => SabrLiveMetadata.decode(concatenateChunks(data.chunks))],
  [UMPPartId.CUEPOINT_LIST, (data) => CuepointList.decode(concatenateChunks(data.chunks))],
]);

let traceCounter = 0;

export async function processUmpResponse(url: string, requestBody: ArrayBuffer, responseBuffer: Uint8Array, aborted: boolean = false): Promise<void> {
  try {
    const requestURL = new URL(url);
    const isOnesie = requestURL.pathname === '/initplayback';
    const isProbe = requestURL.searchParams.get('probe') === '1';
    const payloadBuffer = new Uint8Array(requestBody);

    let payload: unknown;
    let parseError: string | undefined;

    try {
      const raw = payloadBuffer.length === 2
        ? 'Nothing to see here.'
        : (isOnesie ? OnesieRequest.decode(payloadBuffer) : VideoPlaybackAbrRequest.decode(payloadBuffer));
      payload = sanitizeJson(raw);
    } catch (e) {
      payload = null;
      parseError = String(e);
    }

    const parts: UmpTracePart[] = [];
    const segmentMap = new Map<number, Segment>();

    let totalMediaSize = 0;

    try {
      const reader = new UmpReader({
        onPart(type, data) {
          const partTypeName = UMPPartId[type] ?? `UNKNOWN_${type}`;
          const handler = umpPartHandlers.get(type);
          let decoded: unknown;

          try {
            decoded = handler
              ? sanitizeJson(handler(data))
              : (data.getLength() > 0 ? u8ToBase64(concatenateChunks(data.chunks)) : '');
          } catch {
            decoded = null;
          }

          if (partTypeName === 'MEDIA_HEADER' || partTypeName === 'MEDIA' || partTypeName === 'MEDIA_END') {
            const dataRecord = decoded as Record<string, unknown>;
            const headerId = typeof dataRecord?.headerId === 'number' ? dataRecord.headerId : 0;

            if (!segmentMap.has(headerId)) {
              segmentMap.set(headerId, { headerId, parts: [], totalSize: 0 });
            }

            const segment = segmentMap.get(headerId)!;
            segment.parts.push({ type: partTypeName, data: dataRecord });

            if (partTypeName === 'MEDIA') {
              const size = typeof dataRecord?.size === 'number' ? dataRecord.size : 0;
              segment.totalSize += size;
              totalMediaSize += size;
            }
          } else {
            parts.push({ type: partTypeName, data: decoded });
          }
        },
      });

      await reader.feed(new Uint8Array(responseBuffer));
    } catch (e) {
      if (!parseError) parseError = String(e);
    }

    const response = await sendCommand('injected', 'ump-trace', {
      id: `${Date.now()}-${++traceCounter}`,
      timestamp: Date.now(),
      url,
      pathname: requestURL.pathname,
      isOnesie,
      payload,
      parts,
      segments: Array.from(segmentMap.values()),
      totalMediaSize,
      aborted,
      isProbe,
      parseError
    });

    if (!response) {
      console.error(
        '%cump-inspector%c - failed to send UMP trace to content script.',
        'background-color: #dc3545; color: white; padding: 2px 4px; border-radius: 3px; font-weight: bold;',
        'background-color: transparent; color: inherit;'
      );
    }
  } catch (error) {
    console.error(
      '%cump-inspector%c - an unexpected error occurred while processing UMP response.',
      'background-color: #dc3545; color: white; padding: 2px 4px; border-radius: 3px; font-weight: bold;',
      'background-color: transparent; color: inherit;',
      error
    );
  }
}