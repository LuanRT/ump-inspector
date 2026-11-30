import { processUmpResponse } from './processor';
import { isGoogleVideoRequest } from '../helpers';
import { registerCommandHandlers, sendCommand } from '../bridge';
import type { WebPoClient } from '../types';
import { concatenateChunks } from 'googlevideo/utils';

let enabled = false;

//#region Fetch and XHR interception
const originalFetch = window.fetch;

window.fetch = function (input: RequestInfo | URL, init: RequestInit | undefined) {
  const url = (input instanceof Request) ? input.url : input.toString();
  const method = (input instanceof Request) ? input.method : (init && init.method) ? init.method : 'GET';
  const isPost = method.toUpperCase() === 'POST';

  if (enabled && isGoogleVideoRequest(url) && isPost) {
    let requestClone: Request | undefined;

    if (input instanceof Request) {
      requestClone = input.clone();
    }

    return originalFetch(input, init).then((response) => {
      (async () => {
        const clonedResponse = response.clone();

        let requestBody: ArrayBuffer;
        let responseBody: Uint8Array;
        let aborted = false;

        try {
          requestBody = await (input instanceof Request ? requestClone!.arrayBuffer() : Promise.resolve(init!.body)) as ArrayBuffer;

          const chunks: Uint8Array[] = [];
          const reader = clonedResponse.body?.getReader();

          if (reader) {
            try {
              while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                chunks.push(value);
              }
            } catch (e) {
              aborted = e instanceof DOMException && e.name === 'AbortError';
            }
          }

          responseBody = concatenateChunks(chunks);
        } catch {
          // The player may cancel before even starting the request, so errors are expected here.
          return;
        }

        processUmpResponse(url, requestBody, responseBody, aborted);
      })().catch((e) => {
        console.error(
          '%cump-inspector%c - error processing fetch response.',
          'background-color: #dc3545; color: white; padding: 2px 4px; border-radius: 3px; font-weight: bold;',
          'background-color: transparent; color: inherit;',
          e
        );
      });

      return response;
    });
  }

  return originalFetch(input, init);
};

const originalXhrOpen = XMLHttpRequest.prototype.open;
const originalXhrSend = XMLHttpRequest.prototype.send;

XMLHttpRequest.prototype.open = function (method, url) {
  this._method = method;
  this._url = url.toString();
  originalXhrOpen.apply(this, arguments as any);
};

XMLHttpRequest.prototype.send = function (body) {
  const isGoogleVideo = this._url && isGoogleVideoRequest(this._url);
  const isPost = this._method && this._method.toUpperCase() === 'POST';

  if (enabled && isGoogleVideo && isPost) {
    this.addEventListener('load', () => {
      if (this.response && this._url) {
        const requestBody = body as ArrayBuffer;
        const responseBody = this.response;
        processUmpResponse(this._url, requestBody, responseBody);
      }
    });
  }
  originalXhrSend.apply(this, arguments as any);
};
//#endregion

//#region WebPoClient handling
let webPoClient: WebPoClient;

registerCommandHandlers('injected', {
  'set-enabled': (value) => { enabled = value; return true; },
  'webpo-client-presence': async () => {
    const windowTop = window.top as Window & { [key: string]: any };

    let webPoClientKey: string | undefined = 'havuokmhhs-0';

    // NOTE (observed on ytmusic): 
    // Anything other than the first key seems to be a static WebPO client (only returns one potoken no matter the content binding).
    if (!(webPoClientKey in windowTop)) {
      webPoClientKey = Object.keys(windowTop).find((key) => key.startsWith('havuokmhhs'));
    }

    if (webPoClientKey && webPoClientKey in windowTop) {
      webPoClient = await windowTop[webPoClientKey as keyof Window].bevasrs.wpc();
      return true;
    }

    return false;
  },
  'mint-webpo': async (payload) => {
    let webpo: string | undefined;

    try {
      webpo = await webPoClient.mws({
        c: payload.contentBinding,
        mc: payload.mintColdStartTokens,
        me: payload.mintErrorTokens
      });
    } catch (e) {
      return { error: (e instanceof Error) ? e.message : 'Unknown error occurred while minting WEBPO token.' };
    }

    if (!webpo) {
      return { error: 'Tried to mint WebPO token, but got no response from the WebPoClient.' };
    }

    return { webpo };
  }
});

sendCommand('injected', 'get-enabled').then((v) => { enabled = v; }).catch(() => { });
//#endregion