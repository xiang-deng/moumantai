export interface AudioCodec {
  format: 'pcm16' | 'opus' | 'mp3'
  sampleRate: number
}

export interface AudioService {
  transcribe(audio: Buffer, codec: AudioCodec): Promise<string>
  synthesize(text: string, voice?: string): Promise<Buffer>
}
