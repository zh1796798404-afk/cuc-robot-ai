(() => {
  const versionTag = document.getElementById('versionTag');
  const statusCard = document.getElementById('statusCard');
  const statusTitle = document.getElementById('statusTitle');
  const statusSub = document.getElementById('statusSub');
  const tabContent = document.getElementById('tabContent');
  const toggleBtn = document.getElementById('toggleBtn');
  const reconnectBtn = document.getElementById('reconnectBtn');

  let currentEnabled = true;
  let busy = false;
  let pollTimer = null;

  function renderStatus(status) {
    if (!status) return;
    currentEnabled = status.enabled !== false;

    if (status.extensionVersion) {
      versionTag.textContent = `v${status.extensionVersion}`;
    }

    statusCard.classList.remove('connected', 'paused');

    if (!currentEnabled) {
      statusCard.classList.add('paused');
      statusTitle.textContent = '桥接已暂停';
      statusSub.textContent = '已停止与桌面端通信，点击「恢复桥接」即可继续';
      toggleBtn.textContent = '恢复桥接';
      toggleBtn.className = 'btn btn-primary';
    } else if (status.connected) {
      statusCard.classList.add('connected');
      statusTitle.textContent = '已连接到 cuc robot AI版';
      statusSub.textContent = `本地安全通道 ${status.wsUrl || 'ws://127.0.0.1:17892'}`;
      toggleBtn.textContent = '暂停桥接';
      toggleBtn.className = 'btn';
    } else {
      statusTitle.textContent = '等待客户端连接';
      statusSub.textContent = '请打开 cuc robot AI版并切换至「本机 Chrome」模式';
      toggleBtn.textContent = '暂停桥接';
      toggleBtn.className = 'btn';
    }

    tabContent.textContent = '';
    const tab = status.activeTab;
    if (tab && tab.url) {
      const titleEl = document.createElement('div');
      titleEl.className = 'tab-title';
      titleEl.textContent = tab.title || '未命名网页';
      titleEl.title = tab.title || '';

      const urlEl = document.createElement('div');
      urlEl.className = 'tab-url';
      urlEl.textContent = tab.url;
      urlEl.title = tab.url;

      tabContent.appendChild(titleEl);
      tabContent.appendChild(urlEl);
    } else {
      const emptyEl = document.createElement('div');
      emptyEl.className = 'tab-empty';
      emptyEl.textContent = '暂无常规网页标签页（已忽略 chrome:// 系统页）';
      tabContent.appendChild(emptyEl);
    }
  }

  function sendPopupMessage(payload) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(payload, (resp) => {
          if (chrome.runtime.lastError) {
            resolve({ ok: false, error: chrome.runtime.lastError.message });
            return;
          }
          resolve(resp || { ok: false });
        });
      } catch (err) {
        resolve({ ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    });
  }

  async function refreshStatus() {
    const resp = await sendPopupMessage({ type: 'popup_get_status' });
    if (resp && resp.ok && resp.status) {
      renderStatus(resp.status);
    }
  }

  toggleBtn.addEventListener('click', async () => {
    if (busy) return;
    busy = true;
    toggleBtn.disabled = true;
    reconnectBtn.disabled = true;
    try {
      const resp = await sendPopupMessage({
        type: 'popup_set_enabled',
        enabled: !currentEnabled,
      });
      if (resp && resp.ok && resp.status) {
        renderStatus(resp.status);
      }
      setTimeout(() => {
        void refreshStatus();
      }, 350);
    } finally {
      busy = false;
      toggleBtn.disabled = false;
      reconnectBtn.disabled = false;
    }
  });

  reconnectBtn.addEventListener('click', async () => {
    if (busy) return;
    busy = true;
    toggleBtn.disabled = true;
    reconnectBtn.disabled = true;
    reconnectBtn.textContent = '连接中...';
    try {
      const resp = await sendPopupMessage({ type: 'popup_reconnect' });
      if (resp && resp.ok && resp.status) {
        renderStatus(resp.status);
      }
      setTimeout(() => {
        void refreshStatus();
      }, 500);
    } finally {
      busy = false;
      toggleBtn.disabled = false;
      reconnectBtn.disabled = false;
      reconnectBtn.textContent = '重新连接';
    }
  });

  window.addEventListener('unload', () => {
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  });

  void refreshStatus();
  pollTimer = setInterval(() => {
    void refreshStatus();
  }, 1200);
})();
