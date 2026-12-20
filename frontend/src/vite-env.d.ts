/// <reference types="vite/client" />

// Minimal EIP-1193 provider shape (MetaMask) used by this app.
interface EthereumProvider {
    isMetaMask?: boolean;
    request(args: { method: string; params?: unknown[] | Record<string, unknown> }): Promise<unknown>;
    on(event: string, handler: (...args: never[]) => void): void;
    removeListener(event: string, handler: (...args: never[]) => void): void;
}

interface Window {
    ethereum?: EthereumProvider;
}
