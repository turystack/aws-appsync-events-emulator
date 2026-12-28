import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export type TestCertificate = {
	certificateFile: string
	keyFile: string
	/** The PEM, to trust it (`ca`). */
	certificate: string
}

/** A fresh certificate from the script the Docker image runs. */
export function generateTestCertificate(): TestCertificate {
	const directory = mkdtempSync(
		path.join(tmpdir(), 'aws-appsync-events-emulator-'),
	)

	execFileSync('sh', [
		fileURLToPath(
			new URL('../../scripts/generate-certificate.sh', import.meta.url),
		),
		directory,
	])

	const certificateFile = path.join(directory, 'certificate.pem')

	return {
		certificate: readFileSync(certificateFile, 'utf8'),
		certificateFile,
		keyFile: path.join(directory, 'key.pem'),
	}
}
