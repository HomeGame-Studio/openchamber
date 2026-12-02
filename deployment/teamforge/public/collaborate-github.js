export function githubConnection(container, getToken, onConnected = () => {}) {
  const controller = new AbortController();
  let active = false;
  const text = message => { container.textContent = message; };
  function button(label, action) {
    const element = document.createElement('button'); element.type = 'button'; element.textContent = label;
    element.onclick = action; container.append(element); return element;
  }
  async function request(method = 'GET') {
    const token = await getToken();
    if (!token) throw new Error('Sign in again to connect GitHub.');
    const response = await fetch('/api/github', { method, headers: { authorization: `Bearer ${token}` }, signal: controller.signal });
    if (!response.ok) { const value = await response.json(); throw new Error(value.error || 'GitHub connection failed.'); }
    return response;
  }
  async function refresh() {
    try {
      const state = await (await request()).json();
      if (controller.signal.aborted) return;
      text(state.connected ? `GitHub connected${state.login ? ' as ' + state.login : ''}. Channels you configure use this account. Disconnecting stops their GitHub access.` : 'Connect GitHub to use repositories your account can access.');
      if (state.connected) button('Disconnect GitHub', async () => {
        try { await request('DELETE'); await refresh(); } catch (error) { if (!controller.signal.aborted) text(error.message); }
      });
      else if (state.canConnect === false) text('Only workspace admins can connect GitHub. Ask an admin to promote you from Members.');
      else if (state.method === 'cli') button('Connect GitHub', start);
      else if (state.installUrl) {
        const url = new URL(state.installUrl);
        if (url.protocol !== 'https:' || url.hostname !== 'github.com') throw new Error('Invalid GitHub authorization address.');
        const link = document.createElement('a'); link.href = url.href; link.target = '_blank'; link.rel = 'noopener noreferrer'; link.textContent = 'Authorize on GitHub'; container.append(link);
        button('Check connection', refresh);
      } else text('GitHub authorization is unavailable. Contact the workspace owner.');
    } catch (error) { if (!controller.signal.aborted) { text(error.message); button('Retry', refresh); } }
  }
  async function start() {
    if (active || controller.signal.aborted) return;
    active = true; text('Starting GitHub sign-in…');
    try {
      const response = await request('POST');
      const reader = response.body.getReader(); const decoder = new TextDecoder();
      let buffer = ''; let completed = false;
      const receive = line => {
        if (!line.trim()) return;
        const event = JSON.parse(line);
        if (event.type === 'error') throw new Error(event.error || 'GitHub sign-in failed.');
        if (event.type === 'complete') completed = true;
        if (event.type === 'device') {
          text('Enter this one-time code on GitHub:');
          const code = document.createElement('strong'); code.textContent = event.code; container.append(code);
          const link = document.createElement('a'); link.href = 'https://github.com/login/device'; link.target = '_blank'; link.rel = 'noopener noreferrer'; link.textContent = 'Open GitHub to authorize'; container.append(link);
          const help = document.createElement('p'); help.textContent = 'GitHub will identify the application as GitHub CLI. Approve access, then return here. Your repository form stays saved.'; container.append(help);
        }
      };
      try {
        while (!controller.signal.aborted) {
          const { value, done } = await reader.read();
          buffer += decoder.decode(value, { stream: !done });
          if (buffer.length > 65536) throw new Error('Invalid GitHub sign-in response.');
          let end;
          while ((end = buffer.indexOf('\n')) >= 0) { receive(buffer.slice(0, end)); buffer = buffer.slice(end + 1); }
          if (done) { receive(buffer); break; }
        }
      } finally { await reader.cancel().catch(() => {}); }
      if (controller.signal.aborted) return;
      if (!completed) throw new Error('GitHub sign-in ended before authorization. Please retry.');
      await refresh(); await onConnected();
    } catch (error) { if (!controller.signal.aborted) { text(error.message); button('Retry GitHub sign-in', start); } }
    finally { active = false; }
  }
  void refresh();
  return { start, close: () => controller.abort() };
}
