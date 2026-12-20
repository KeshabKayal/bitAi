# Rogue Capital frontend

React 19 + TypeScript + Vite + Tailwind. The wallet is reached through `window.ethereum` (MetaMask), with ethers for encoding.

```bash
cp .env.example .env   # VITE_API_BASE_URL=http://localhost:5000
npm install
npm run dev            # http://localhost:5173
npm run lint
npm run build          # output in dist/ (Vercel: root directory "frontend", preset Vite)
```

- How the UI talks to the API and the wallet: [API_INTEGRATION.md](API_INTEGRATION.md)
- Endpoints: [../docs/api-reference.md](../docs/api-reference.md)
- Project overview and local setup: [../README.md](../README.md)
