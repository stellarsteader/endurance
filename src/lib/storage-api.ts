export type StorageLocationId = "app-data" | "chats" | "keys" | "browser-data" | "updates" | "ollama";

export interface StorageLocation {
  id: StorageLocationId;
  path: string;
  exists: boolean;
  revealable: boolean;
}

export interface StorageAPI {
  locations(): Promise<StorageLocation[]>;
  reveal(id: StorageLocationId): Promise<void>;
}

declare global {
  interface Window {
    enduranceStorage?: StorageAPI;
  }
}
