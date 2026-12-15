export const CHROME_BRIDGE_PORT = 17892;
export const CHROME_BRIDGE_HOST = '127.0.0.1';

export type BridgeRpcMethod =
  | 'get_active_tab'
  | 'create_tab'
  | 'close_tab'
  | 'focus_tab'
  | 'navigate'
  | 'go_back'
  | 'go_forward'
  | 'reload'
  | 'set_zoom'
  | 'capture_screenshot'
  | 'take_interactive_snapshot'
  | 'inspect_dom'
  | 'click_by_uid'
  | 'click_by_text'
  | 'fill_by_uid'
  | 'scroll_page'
  | 'execute_plugin_extract'
  | 'extract_detail_article'
  | 'run_pre_actions'
  | 'execute_pagination_step'
  | 'clear_highlights'
  | 'start_region_capture'
  | 'cancel_region_capture';

export interface BridgeTabInfo {
  tabId: number;
  url: string;
  title: string;
  isLoading: boolean;
}

export interface BridgeRequestMessage {
  type: 'request';
  id: string;
  method: BridgeRpcMethod;
  params?: Record<string, unknown>;
}

export interface BridgeResponseMessage {
  type: 'response';
  id: string;
  ok: boolean;
  result?: unknown;
  error?: string;
}

export interface BridgeHelloMessage {
  type: 'hello';
  extensionVersion: string;
  capabilities?: string[];
  activeTab?: BridgeTabInfo;
}

export interface BridgeTabUpdateMessage {
  type: 'tab_update';
  activeTab: BridgeTabInfo;
}

export interface BridgeRegionCapturedMessage {
  type: 'region_captured';
  attachment: {
    id: string;
    dataUrl: string;
    label: string;
    source: 'region_crop';
    regionContext: {
      rect: { x: number; y: number; width: number; height: number };
      pageUrl: string;
      pageTitle: string;
      sampleText: string;
      matchedSelectors: string[];
      candidateLists: Array<{
        itemSelector: string;
        count: number;
        sampleHtml: string;
        sampleText: string;
      }>;
    };
  };
}
