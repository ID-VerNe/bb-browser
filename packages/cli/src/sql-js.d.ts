declare module "sql.js/dist/sql-wasm-browser.js" {
  export interface SqlJsQueryExecResult {
    columns: string[];
    values: Array<Array<number | string | Uint8Array | null>>;
  }

  export interface SqlJsDatabase {
    exec(sql: string): SqlJsQueryExecResult[];
    run(sql: string): SqlJsDatabase;
    export(): Uint8Array;
    close(): void;
  }

  export interface SqlJsStatic {
    Database: new (data?: ArrayLike<number> | Buffer | null) => SqlJsDatabase;
  }

  export interface SqlJsConfig {
    wasmBinary?: ArrayLike<number> | ArrayBuffer | Uint8Array;
  }

  export default function initSqlJs(config?: SqlJsConfig): Promise<SqlJsStatic>;
}
