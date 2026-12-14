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

declare module 'opusscript' {
  export default class OpusScript {
    static Application: {
      VOIP: number;
      AUDIO: number;
      RESTRICTED_LOWDELAY: number;
    };
    constructor(samplingRate: number, channels: number, application: number);
    encode(buffer: Buffer, frameSize: number): Buffer;
    decode(buffer: Buffer): Buffer;
    delete(): void;
  }
}
