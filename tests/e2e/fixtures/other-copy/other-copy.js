// A second "Agent Chrome" install with its own ID: it holds the debugger on a tab so its bar shows everywhere.
self.hold = async (tabId) => {
  await chrome.debugger.attach({ tabId }, "1.3");
  await chrome.debugger.sendCommand({ tabId }, "Runtime.enable");
};
self.release = (tabId) => chrome.debugger.detach({ tabId });
