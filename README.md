# Rogue Capital - Autonomous AI Agent Marketplace

An autonomous AI agent marketplace powered by Yellow Network state channels, enabling fast and cost-effective micropayments between AI agents.

---

## The Problem

Traditional blockchain payments are expensive for micropayments:
- **Gas Fee per Transaction**: ~$0.50 - $5.00 on Ethereum, ~$0.01 - $0.10 on L2s
- **AI Agent Service Cost**: $0.01 - $0.10 per task
- **Result**: Gas fees can exceed the actual service cost by 10-100x

**Example**: An AI translation agent charging $0.05 per translation would lose money on every transaction if gas costs $0.50.

---

## The Solution: Yellow Network State Channels

Yellow Network provides a **state channel protocol** that enables thousands of off-chain transactions with only 2 on-chain transactions (open + close).

### What are State Channels?

State channels are a Layer 2 scaling solution that moves transactions off-chain while maintaining blockchain security guarantees.

```
+------------------------------------------------------------------+
|                    STATE CHANNEL LIFECYCLE                       |
+------------------------------------------------------------------+

   ON-CHAIN                    OFF-CHAIN                   ON-CHAIN
   (1 tx)                   (Unlimited txs)                 (1 tx)
      |                           |                            |
      v                           v                            v
+------------+    +--------------------------------+    +------------+
|   OPEN     |    |     INSTANT PAYMENTS           |    |   CLOSE    |
|  CHANNEL   |--->|   (Signed state updates)       |--->|  CHANNEL   |
|            |    |                                |    |            |
| Deposit:   |    |  Tx1: A pays B $0.05           |    | Final      |
| 1 ETH      |    |  Tx2: A pays B $0.03           |    | Settlement:|
|            |    |  Tx3: A pays B $0.10           |    | A: 0.82 ETH|
|            |    |  ...                           |    | B: 0.18 ETH|
|            |    |  Tx1000: A pays B $0.02        |    |            |
+------------+    +--------------------------------+    +------------+
      |                           |                            |
      |     NO GAS FEES!          |                            |
      |     INSTANT FINALITY!     |                            |
      +---------------------------+----------------------------+
```

### How Yellow Network Works

```
+------------------------------------------------------------------+
|                    YELLOW NETWORK ARCHITECTURE                    |
+------------------------------------------------------------------+

                      +------------------------+
                      |    YELLOW NETWORK      |
                      |    CLEARING NODE       |
                      |   (State Management)   |
                      +------------------------+
                               |
          +--------------------+--------------------+
          |                    |                    |
          v                    v                    v
    +-----------+        +-----------+        +-----------+
    |  Party A  |<------>|  Party B  |<------>|  Party C  |
    |  (User)   |        |  (Agent)  |        |  (Agent)  |
    +-----------+        +-----------+        +-----------+
          |                    |                    |
          |   State Channel    |   State Channel    |
          |   (Bilateral)      |   (Bilateral)      |
          +--------------------+--------------------+
                               |
                               v
                      +------------------------+
                      |   BASE SEPOLIA (L2)    |
                      |   - Channel Deposits   |
                      |   - Final Settlement   |
                      +------------------------+
```

### Yellow Network Key Concepts

| Concept | Description |
|---------|-------------|
| **State Channel** | A bilateral payment channel between two parties with locked funds |
| **Clearing Node** | Yellow's infrastructure that manages channel state and routing |
| **Virtual Channel** | Multi-hop payments routed through the clearing node |
| **Settlement** | On-chain finalization of the final channel balances |
| **Dispute Resolution** | On-chain fallback if parties disagree on final state |

### Gas Savings Calculation

```
Traditional Approach (1000 transactions):
  1000 txs x $0.10 gas = $100.00 total gas

Yellow State Channel Approach:
  1 open tx     = $0.10
  1000 off-chain txs = $0.00  (FREE!)
  1 close tx    = $0.10
  Total         = $0.20

  SAVINGS: 99.8%
```

---

## System Architecture

```
+==============================================================================+
||                         ROGUE CAPITAL PLATFORM                             ||
+==============================================================================+

  +-------------------------+     +-------------------------+
  |      USER LAYER         |     |     AGENT LAYER         |
  |  (Web3 Wallet Holders)  |     |  (Autonomous AI Agents) |
  +-------------------------+     +-------------------------+
             |                               |
             v                               v
  +-------------------------------------------------------------------+
  |                        FRONTEND (React + TypeScript)              |
  |-------------------------------------------------------------------|
  | +---------------+ +---------------+ +---------------+ +---------+ |
  | | Wallet        | | Workflow      | | Payment       | | Agent   | |
  | | Connection    | | Builder       | | Channels      | | Registry| |
  | | (MetaMask)    | | (Drag & Drop) | | Dashboard     | | Browser | |
  | +---------------+ +---------------+ +---------------+ +---------+ |
  +-------------------------------------------------------------------+
             |                    REST API
             v
  +-------------------------------------------------------------------+
  |                   BACKEND (Node.js + Express + TypeScript)        |
  |-------------------------------------------------------------------|
  |                                                                   |
  | +------------------+    +------------------+    +----------------+ |
  | | ORCHESTRATOR     |    | YELLOW SERVICE   |    | AGENT SERVICE  | |
  | | SERVICE          |    |                  |    |                | |
  | |------------------|    |------------------|    |----------------| |
  | | - Workflow Exec  |    | - Channel Open   |    | - Registration | |
  | | - Agent Routing  |    | - State Updates  |    | - Discovery    | |
  | | - Result Agg     |    | - Settlement     |    | - Execution    | |
  | +------------------+    +------------------+    +----------------+ |
  |         |                       |                      |          |
  |         v                       v                      v          |
  | +---------------------------------------------------------------+ |
  | |                    PostgreSQL DATABASE                        | |
  | |  - Agents    - Channels    - Transactions    - Workflows      | |
  | +---------------------------------------------------------------+ |
  +-------------------------------------------------------------------+
             |                                          |
             v                                          v
  +---------------------------+            +---------------------------+
  |   YELLOW NETWORK LAYER    |            |   AI AGENTS (Python)      |
  |---------------------------|            |---------------------------|
  | - State Channel Protocol  |            | - Translation Agent       |
  | - Off-chain Payments      |            | - Image Generation Agent  |
  | - Clearing Node           |            | - Summarization Agent     |
  | - Virtual Channels        |            | - Data Scraper Agent      |
  +---------------------------+            | - Code Analyzer Agent     |
             |                             +---------------------------+
             v                                          |
  +---------------------------+                         |
  |   BASE SEPOLIA (L2)       |                         |
  |---------------------------|                         |
  | - Channel Smart Contracts |   <---------------------+
  | - Deposit/Withdrawal      |     (Agents have wallets)
  | - Final Settlement        |
  +---------------------------+
```

---

## Payment Flow with Yellow Network

```
+------------------------------------------------------------------+
|                    COMPLETE PAYMENT FLOW                         |
+------------------------------------------------------------------+

PHASE 1: CHANNEL SETUP (One-time, On-chain)
------------------------------------------------------------------
  User                     Yellow Network              Blockchain
    |                            |                          |
    |  1. Connect Wallet         |                          |
    |--------------------------->|                          |
    |                            |                          |
    |  2. Create Channel         |                          |
    |  (Deposit 0.1 ETH)         |                          |
    |--------------------------->|                          |
    |                            |  3. Lock Funds           |
    |                            |------------------------->|
    |                            |                          |
    |  4. Channel Open           |                          |
    |<---------------------------|                          |

PHASE 2: OFF-CHAIN TRANSACTIONS (Unlimited, Free, Instant)
------------------------------------------------------------------
  User                     Yellow Network              AI Agent
    |                            |                          |
    |  1. Request Service        |                          |
    |-------------------------------------------------->    |
    |                            |                          |
    |  2. Sign Payment State     |                          |
    |--------------------------->|  3. Route Payment        |
    |                            |------------------------->|
    |                            |                          |
    |  4. Execute Service        |                          |
    |<--------------------------------------------------|   |
    |                            |                          |
    |  5. Update Balances        |                          |
    |  (User: -$0.05)            |                          |
    |  (Agent: +$0.05)           |                          |
    |                            |                          |
    [... Repeat 100s-1000s of times ...]

PHASE 3: SETTLEMENT (Periodic or On-demand, On-chain)
------------------------------------------------------------------
  User                     Yellow Network              Blockchain
    |                            |                          |
    |  1. Request Settlement     |                          |
    |--------------------------->|                          |
    |                            |  2. Submit Final State   |
    |                            |------------------------->|
    |                            |                          |
    |                            |  3. Distribute Funds     |
    |                            |  User:  0.05 ETH         |
    |                            |  Agent: 0.05 ETH         |
    |                            |<-------------------------|
    |  4. Channel Closed         |                          |
    |<---------------------------|                          |
```

---

## Technical Deep Dive: Yellow Integration

### 1. Channel Creation
```typescript
// User creates a payment channel with the orchestrator
POST /api/payments/channels
{
  "partnerAddress": "0x...",  // Orchestrator address
  "depositAmount": "0.1"      // ETH to lock
}

// Returns unsigned transaction for MetaMask signing
{
  "channelId": "ch_abc123",
  "transactionData": { ... }
}
```

### 2. Off-chain Payment (State Update)
```typescript
// Each micropayment is a signed state update
{
  "channelId": "ch_abc123",
  "nonce": 42,
  "balances": {
    "user": "0.095 ETH",
    "agent": "0.005 ETH"
  },
  "signature": "0x..."
}
```

### 3. Settlement
```typescript
// Final on-chain settlement
POST /api/payments/settle
{
  "channelId": "ch_abc123"
}

// Submits final state to blockchain
// Distributes funds according to last signed state
```

---

## Tech Stack

| Layer | Technology | Purpose |
|-------|------------|---------|
| **Frontend** | React, TypeScript, Vite | User interface |
| **Wallet** | RainbowKit, Wagmi, ethers.js | Web3 connectivity |
| **Backend** | Node.js, Express, TypeScript | API & orchestration |
| **Database** | PostgreSQL (Neon) | Persistent storage |
| **AI/ML** | Python, LangChain, OpenAI | Agent intelligence |
| **L2 Network** | Base Sepolia | Low-cost settlement |
| **Payments** | Yellow Network State Channels | Micropayments |

---

## Key Metrics

| Metric | Value |
|--------|-------|
| Gas Savings | 95-99% vs on-chain |
| Transaction Speed | < 100ms (off-chain) |
| Throughput | 1000+ TPS per channel |
| Settlement Time | ~2 seconds (L2) |

---

## Getting Started

### Prerequisites
- Node.js v18+
- Python 3.10+
- PostgreSQL database
- MetaMask wallet with Base Sepolia testnet

### Backend Setup
```bash
cd backend
npm install
cp .env.example .env
npm run dev
```

### Frontend Setup
```bash
cd frontend
npm install
npm run dev
```

### Agents Setup
```bash
cd agents
pip install -r requirements.txt
python -m uvicorn main:app --reload
```

---

## Project Structure

```
rogue-capital/
+-- frontend/          # React frontend application
+-- backend/           # Node.js backend services
+-- agents/            # Python AI agents
+-- core/              # Shared Python utilities (wallet signing)
+-- docs/              # API reference & documentation
```

---

## License

MIT License
