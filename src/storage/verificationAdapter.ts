import { GetObjectTaggingCommand, S3Client } from '@aws-sdk/client-s3';
import { ConfigError, type ServerConfig } from '../config.js';

export type ScanStatus = 'Pending' | 'Clean' | 'Rejected' | 'Failed';

export interface VerificationInput {
  fileId: string;
  key: string;
  bytes: number;
  sha256: string;
  mime: string;
}
export interface VerificationResult {
  status: ScanStatus;
  /** Recorded in the audit trail. */
  auditMarker: string;
}
export interface VerificationAdapter {
  readonly name: string;
  scan(input: VerificationInput): Promise<VerificationResult>;
  /**
   * Only for scanners that finish after the upload has returned (GuardDuty): looks up the verdict of a file that is
   * still Pending. Resolves to undefined while the scan has not finished or its result cannot be read yet.
   */
  resolve?(input: { key: string }): Promise<VerificationResult | undefined>;
}

export const DEV_STUB_MARKER = 'development-stub: no malware scan was performed';

/** Marks every file Clean without scanning. Only for artificial local fixtures. */
export class DevelopmentStubVerifier implements VerificationAdapter {
  readonly name = 'development-stub';
  async scan(): Promise<VerificationResult> {
    return { status: 'Clean', auditMarker: DEV_STUB_MARKER };
  }
}

/** Used when no scanner is available: files stay Pending and inaccessible. */
export class UnconfiguredScanner implements VerificationAdapter {
  readonly name = 'approved-scanner';
  async scan(): Promise<VerificationResult> {
    return { status: 'Pending', auditMarker: 'approved-scanner: not configured; file left Pending' };
  }
}

/** Tag that GuardDuty Malware Protection for S3 puts on every object it has scanned. */
export const GUARDDUTY_SCAN_TAG = 'GuardDutyMalwareScanStatus';

/**
 * Maps the value of the GuardDuty scan tag to a verdict. Anything that is not a clear "no threats" is refused:
 * THREATS_FOUND is Rejected; UNSUPPORTED (for example a password-protected file), ACCESS_DENIED and FAILED mean the file
 * was not checked, so it is Failed and the user uploads it again. An unknown value is treated the same way.
 */
export function verdictFromGuardDutyTag(value: string): VerificationResult {
  switch (value) {
    case 'NO_THREATS_FOUND':
      return { status: 'Clean', auditMarker: 'guardduty-s3: scanned, no threats found' };
    case 'THREATS_FOUND':
      return { status: 'Rejected', auditMarker: 'guardduty-s3: malware found; file rejected' };
    default:
      return { status: 'Failed', auditMarker: `guardduty-s3: file was not scanned (${value}); file refused` };
  }
}

export interface GuardDutyScannerOptions {
  /** Injected AWS SDK v3 client; credentials come from the SDK default chain. */
  client: Pick<S3Client, 'send'>;
  bucket: string;
  /** Same key prefix the S3 file storage uses, so the scanner finds the object that was stored. */
  keyPrefix: string;
}

/**
 * Scanning is done by Amazon GuardDuty Malware Protection for S3, which watches the uploads bucket and tags each new
 * object with `GuardDutyMalwareScanStatus` a short time after the upload. The upload leaves the file Pending; the first
 * read that happens after the tag exists records the verdict (see the files module).
 */
export class GuardDutyS3Scanner implements VerificationAdapter {
  readonly name = 'guardduty-s3';
  private readonly prefix: string;

  constructor(private readonly options: GuardDutyScannerOptions) {
    this.prefix = options.keyPrefix.replace(/^\/+|\/+$/g, '');
  }

  async scan(): Promise<VerificationResult> {
    return { status: 'Pending', auditMarker: 'guardduty-s3: stored; waiting for the GuardDuty scan result' };
  }

  async resolve(input: { key: string }): Promise<VerificationResult | undefined> {
    let tags;
    try {
      const out = await this.options.client.send(
        new GetObjectTaggingCommand({ Bucket: this.options.bucket, Key: `${this.prefix}/${input.key}` }),
      );
      tags = out.TagSet ?? [];
    } catch {
      // The result is simply not readable yet; the caller keeps the file Pending and asks again later.
      return undefined;
    }
    const value = tags.find((t) => t.Key === GUARDDUTY_SCAN_TAG)?.Value;
    return value === undefined ? undefined : verdictFromGuardDutyTag(value);
  }
}

type VerifierConfig = Pick<ServerConfig, 'nodeEnv' | 'fileScanDriver'> & { storage?: ServerConfig['storage'] };

/**
 * The development stub is selectable only when NODE_ENV is development or test. `approved-scanner` is GuardDuty when
 * files are stored in S3; without S3 there is nothing for GuardDuty to scan, so files stay Pending.
 */
export function createVerificationAdapter(config: VerifierConfig): VerificationAdapter {
  if (config.fileScanDriver === 'development-stub') {
    if (config.nodeEnv !== 'development' && config.nodeEnv !== 'test') {
      throw new ConfigError(['FILE_SCAN_DRIVER: forbidden_in_production']);
    }
    return new DevelopmentStubVerifier();
  }
  const aws = config.storage?.driver === 's3' ? config.storage.aws : undefined;
  if (aws) {
    return new GuardDutyS3Scanner({ client: new S3Client({ region: aws.region }), bucket: aws.bucket, keyPrefix: aws.keyPrefix });
  }
  return new UnconfiguredScanner();
}
