/**
 * Minimal local declaration for `jsdom`, covering only the surface the
 * integration tests consume. We avoid installing `@types/jsdom` because
 * the only caller is a single test file and the full type package is
 * heavier than this shim.
 */
declare module 'jsdom' {
  export interface ConstructorOptions {
    url?: string;
    referrer?: string;
    contentType?: string;
    includeNodeLocations?: boolean;
    storageQuota?: number;
  }

  export class JSDOM {
    constructor(html?: string, options?: ConstructorOptions);
    readonly window: Window &
      typeof globalThis & {
        HTMLElement: typeof HTMLElement;
        document: Document;
        Node: typeof Node;
        NodeFilter: typeof NodeFilter;
        Element: typeof Element;
        Document: typeof Document;
      };
  }
}
