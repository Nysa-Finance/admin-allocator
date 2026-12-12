# Nysa Allocator

Emergency console for the RWA Prime vault: change the weights of the markets it already has and move the funds, signed
with Phantom by the vault's allocation admin (or vault admin). The program on chain enforces who may do what; new
markets can't be added here.

## Before an emergency

The signing wallet needs SOL for fees and a few cents of USDC: each fund move charges the signer a rounding lamport,
and without it the move fails. Weight changes alone need only SOL.

## Run

```bash
nvm use
npm install
npm run dev
```

`SOLANA_RPC` in `.env.local` (see `.env.example`).

## Deploy on Vercel

New project with this folder as root directory, environment variable `SOLANA_RPC`. The page shows public chain data to
anyone with the URL and every visitor costs RPC calls, so turn on Vercel's Deployment Protection.
