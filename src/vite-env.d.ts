/// <reference types="vite/client" />

import type { HarvesterAPI } from '@shared/ipc';

declare global {
  interface Window {
    harvesterAPI: HarvesterAPI;
  }
}

export {};
