declare module 'prism-media' {
  import { Transform, TransformOptions } from 'node:stream';

  export namespace opus {
    export interface DecoderOptions extends TransformOptions {
      rate?: number;
      channels?: number;
      frameSize?: number;
    }

    export class Decoder extends Transform {
      constructor(options?: DecoderOptions);
    }

    export class Encoder extends Transform {
      constructor(options?: DecoderOptions);
    }
  }
}

