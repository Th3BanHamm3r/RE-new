// Firefox APIs used by RE:new. The runtime still verifies the sender and data
// received across tab boundaries before trusting a message or page result.
type RenewRequest =
  | { kind: "identity" }
  | { kind: "badge"; count: number }
  | {
      kind:
        | "create"
        | "remove"
        | "market"
        | "photos"
        | "videoConfig"
        | "params"
        | "videoDone";
      actor: string;
    }
  | { kind: "composer" | "item"; actor: string; listing: string }
  | { kind: "video"; actor: string; url: string }
  | { kind: "backupRead" | "backupClear"; actor: string; listing: string }
  | {
      kind: "comparePhotos";
      actor: string;
      listing: string;
      photos: { id: string; url: string }[];
    }
  | {
      kind: "backupSave";
      actor: string;
      listing: string;
      value: ReturnType<typeof Renew.payload>;
      structuredDescription: boolean;
      photos: { id: string; url: string }[];
      video: Blob | null;
    };

interface RenewBackup {
  value: ReturnType<typeof Renew.payload>;
  structuredDescription: boolean;
  photos: Blob[];
  video: Blob | null;
}

interface RenewReplies {
  identity: { user: string; token: string };
  badge: true;
  create: string;
  remove: string;
  market: string;
  photos: string;
  composer: string;
  item: {
    __typename: string;
    target: Record<string, unknown> & { id: string };
    otherPrices?: unknown[];
    otherShipping?: Record<string, unknown>[];
    otherVisibility?: Record<string, unknown>[];
  };
  videoConfig: string | Record<string, unknown>;
  params: { lsd: string } & Record<string, string | number | boolean>;
  video: Blob;
  videoDone: true;
  backupSave: true;
  backupRead: RenewBackup | null;
  backupClear: true;
  comparePhotos: { match: boolean; reason: string };
}

type RenewReply<T extends RenewRequest = RenewRequest> =
  | { value: RenewReplies[T["kind"]]; error?: never; code?: never }
  | {
      value?: never;
      error: string;
      code?: "ITEM_NOT_READY" | "VIDEO_SOURCE_EXPIRED";
    };

type RenewCheckpoint = {
  original: string;
  time: number;
  deleteFirst?: true;
  backup?: boolean;
  submittedPhotoIds?: string[];
  submittedVideoIds?: string[];
} & (
  | { stage: "create pending" | "removal pending"; replacement: null }
  | { stage: "replacement created" | "removal pending"; replacement: string }
);

interface RenewTab {
  id: number;
  windowId: number;
  cookieStoreId?: string;
  url?: string;
  status?: "loading" | "complete";
  active: boolean;
  incognito: boolean;
}

interface RenewSender {
  id?: string;
  tab?: RenewTab;
  frameId?: number;
  url?: string;
  documentId?: string;
}

interface RenewEvent<Args extends unknown[] = []> {
  addListener(listener: (...args: Args) => void): void;
}

interface RenewPort {
  name: string;
  sender?: RenewSender;
  onDisconnect: RenewEvent<[port: RenewPort]>;
  onMessage: RenewEvent<[message: "locked", port: RenewPort]>;
  postMessage(message: "locked"): void;
  disconnect(): void;
}

declare const browser: {
  runtime: {
    id: string;
    getManifest(): { version: string; content_scripts: { js: string[] }[] };
    getURL(path: string): string;
    connect(options: { name: string }): RenewPort;
    sendMessage<T extends RenewRequest>(message: T): Promise<RenewReply<T>>;
    onInstalled: RenewEvent;
    onConnect: RenewEvent<[port: RenewPort]>;
    onMessage: {
      addListener(
        listener: (
          message: RenewRequest,
          sender: RenewSender,
        ) => Promise<RenewReply>,
      ): void;
    };
  };
  storage: {
    local: {
      get(
        key: "renew.toolboxCollapsed",
      ): Promise<{ "renew.toolboxCollapsed"?: boolean }>;
      set(entries: { "renew.toolboxCollapsed": boolean }): Promise<void>;
      get(key: string): Promise<Partial<Record<string, RenewCheckpoint>>>;
      set(entries: Record<string, RenewCheckpoint>): Promise<void>;
      remove(keys: string | string[]): Promise<void>;
    };
  };
  permissions: {
    contains(request: { origins: string[] }): Promise<boolean>;
  };
  action: {
    setTitle(details: { tabId: number; title: string | null }): Promise<void>;
    setBadgeText(details: { tabId: number; text: string }): Promise<void>;
    onClicked: RenewEvent<[tab: RenewTab]>;
  };
  tabs: {
    get(tabId: number): Promise<RenewTab>;
    query(
      filter: { windowId: number } | { url: string[] },
    ): Promise<RenewTab[]>;
    create(options: {
      url: string;
      active: boolean;
      windowId: number;
      cookieStoreId: string;
    }): Promise<RenewTab>;
    update(tabId: number, options: { active: boolean }): Promise<RenewTab>;
    remove(tabId: number): Promise<void>;
    onActivated: RenewEvent<[info: { tabId: number }]>;
    onRemoved: RenewEvent<[tabId: number]>;
    onUpdated: {
      addListener(
        listener: (
          tabId: number,
          change: { url?: string; status?: "loading" | "complete" },
          tab: RenewTab,
        ) => void,
        filter: { properties: ("url" | "status")[]; urls: string[] },
      ): void;
    };
  };
  scripting: {
    executeScript(options: {
      target: { tabId: number; frameIds: [0] };
      world: "ISOLATED";
      func: () => boolean;
    }): Promise<{ result?: boolean; error?: unknown }[]>;
    executeScript(options: {
      target: { tabId: number; frameIds: [0] };
      files: string[];
    }): Promise<{ error?: unknown }[]>;
    executeScript<Args extends unknown[], Value>(options: {
      target: { tabId: number };
      world: "MAIN";
      func: (...args: Args) => Value;
      args: Args;
    }): Promise<{ result?: Awaited<Value>; error?: unknown }[]>;
  };
};
