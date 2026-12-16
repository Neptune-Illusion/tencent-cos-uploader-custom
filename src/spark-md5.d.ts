declare module 'spark-md5' {
	interface ArrayBufferHasher {
		append(bytes: ArrayBuffer): this;
		end(): string;
		destroy(): void;
	}
	const SparkMD5: { ArrayBuffer: new () => ArrayBufferHasher };
	export default SparkMD5;
}
