/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_PROXY_AVAILABLE?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
