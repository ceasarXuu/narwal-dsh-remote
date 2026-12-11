interface SeatOperations<T> {
    readNames(): Promise<readonly string[]>;
    start(name: string): Promise<T>;
}
/** Serialize admission for one root and role until DSH publishes the new child. */
export declare class SeatAdmission {
    private readonly pending;
    start<T>(root: string, prefix: string, max: number, ops: SeatOperations<T>): Promise<T>;
}
export {};
