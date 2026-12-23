/** Resolves with a TCP port that was free when the OS handed it out. */
export declare function genPort(): Promise<number>;
export default genPort;
