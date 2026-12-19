import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

describe('UI shell, HomeView, and HistoryView rendering', () => {
  it('renders AppShell logo, HomeView quick search, and HistoryView safely', async () => {
    const server = await createServer({ server: { middlewareMode: true }, appType: 'custom', logLevel: 'silent' });
    try {
      const { default: AppShell } = await server.ssrLoadModule('/ui/components/AppShell.jsx');
      const { default: HomeView } = await server.ssrLoadModule('/ui/components/HomeView.jsx');
      const { default: HistoryView } = await server.ssrLoadModule('/ui/components/HistoryView.jsx');

      const shellHtml = renderToStaticMarkup(
        React.createElement(AppShell, { activeTab: 'home', onNavigate: () => {}, menuOpen: true }, null)
      );
      assert.match(shellHtml, /railrelay-logo-192\.png/);
      assert.match(shellHtml, /Connecting Transit/);

      const homeHtml = renderToStaticMarkup(
        React.createElement(HomeView, {
          journey: { source: 'Barasat', destination: 'Payradanga', legs: [{ train: '33860' }] },
          statusData: null,
          monitoringEnabled: true,
          onOpenSearch: () => {},
          onOpenJourney: () => {},
          onQuickTrack: () => {},
        })
      );
      assert.match(homeHtml, /Live Monitoring/);
      assert.match(homeHtml, /Barasat to Payradanga/);

      const emptyHistoryHtml = renderToStaticMarkup(React.createElement(HistoryView, { journeys: [] }));
      assert.match(emptyHistoryHtml, /No saved journeys yet/);

      const historyHtml = renderToStaticMarkup(
        React.createElement(HistoryView, {
          journeys: [
            {
              id: 'trip-bad-date',
              source: 'Barasat',
              destination: 'Payradanga',
              recorded: 'not-a-valid-date',
              risk: 'HIGH RISK',
              legs: [{ train: '33860' }, { train: '31811' }],
            },
          ],
        })
      );
      assert.doesNotMatch(historyHtml, /Invalid Date/);
      assert.match(historyHtml, /Date unavailable/);
      assert.match(historyHtml, /2 legs \(33860 → 31811\)/);
      assert.match(historyHtml, /high-risk/);
    } finally {
      await server.close();
    }
  });
});
