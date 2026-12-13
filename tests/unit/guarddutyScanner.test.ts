import { GetObjectTaggingCommand, S3Client } from '@aws-sdk/client-s3';
import { mockClient } from 'aws-sdk-client-mock';
import { beforeEach, describe, expect, it } from 'vitest';
import { ConfigError } from '../../src/config.js';
import {
  GUARDDUTY_SCAN_TAG,
  GuardDutyS3Scanner,
  UnconfiguredScanner,
  createVerificationAdapter,
  verdictFromGuardDutyTag,
} from '../../src/storage/verificationAdapter.js';

const s3 = mockClient(S3Client);
const scanner = () => new GuardDutyS3Scanner({ client: new S3Client({ region: 'ap-south-1' }), bucket: 'uploads-bucket', keyPrefix: '/uploads/' });

beforeEach(() => s3.reset());

describe('GuardDuty tag to verdict', () => {
  it('only NO_THREATS_FOUND is Clean', () => {
    expect(verdictFromGuardDutyTag('NO_THREATS_FOUND').status).toBe('Clean');
  });

  it('THREATS_FOUND is Rejected', () => {
    expect(verdictFromGuardDutyTag('THREATS_FOUND').status).toBe('Rejected');
  });

  it.each(['UNSUPPORTED', 'ACCESS_DENIED', 'FAILED', 'SOMETHING_NEW', ''])('%j is refused (Failed), never Clean', (value) => {
    expect(verdictFromGuardDutyTag(value).status).toBe('Failed');
  });
});

describe('GuardDutyS3Scanner', () => {
  it('leaves a file Pending at upload time', async () => {
    const result = await scanner().scan();
    expect(result.status).toBe('Pending');
    expect(s3.commandCalls(GetObjectTaggingCommand)).toHaveLength(0);
  });

  it('reads the tag of the stored object (prefix + key) and returns Clean', async () => {
    s3.on(GetObjectTaggingCommand).resolves({ TagSet: [{ Key: 'other', Value: 'x' }, { Key: GUARDDUTY_SCAN_TAG, Value: 'NO_THREATS_FOUND' }] });
    const result = await scanner().resolve({ key: 'test/org/file/original.pdf' });
    expect(result?.status).toBe('Clean');
    const call = s3.commandCalls(GetObjectTaggingCommand)[0];
    expect(call.args[0].input).toEqual({ Bucket: 'uploads-bucket', Key: 'uploads/test/org/file/original.pdf' });
  });

  it('returns Rejected when GuardDuty found malware', async () => {
    s3.on(GetObjectTaggingCommand).resolves({ TagSet: [{ Key: GUARDDUTY_SCAN_TAG, Value: 'THREATS_FOUND' }] });
    expect((await scanner().resolve({ key: 'k.pdf' }))?.status).toBe('Rejected');
  });

  it('returns undefined while the scan tag is not there yet', async () => {
    s3.on(GetObjectTaggingCommand).resolves({ TagSet: [] });
    expect(await scanner().resolve({ key: 'k.pdf' })).toBeUndefined();
  });

  it('returns undefined (stays Pending) when the tag cannot be read', async () => {
    s3.on(GetObjectTaggingCommand).rejects(Object.assign(new Error('boom'), { name: 'ServiceUnavailable' }));
    expect(await scanner().resolve({ key: 'k.pdf' })).toBeUndefined();
  });
});

describe('verification adapter selection with GuardDuty', () => {
  const aws = { region: 'ap-south-1', bucket: 'uploads-bucket', keyPrefix: 'uploads/' };

  it('uses GuardDuty for approved-scanner when files are stored in S3', () => {
    const adapter = createVerificationAdapter({
      nodeEnv: 'production', fileScanDriver: 'approved-scanner', storage: { driver: 's3', maxUploadBytes: 10, aws },
    });
    expect(adapter.name).toBe('guardduty-s3');
    expect(typeof adapter.resolve).toBe('function');
  });

  it('leaves files Pending when approved-scanner has no S3 storage to watch', () => {
    const adapter = createVerificationAdapter({
      nodeEnv: 'production', fileScanDriver: 'approved-scanner', storage: { driver: 'local', maxUploadBytes: 10 },
    });
    expect(adapter).toBeInstanceOf(UnconfiguredScanner);
  });

  it('still forbids the development stub in production', () => {
    expect(() => createVerificationAdapter({ nodeEnv: 'production', fileScanDriver: 'development-stub' })).toThrow(ConfigError);
  });
});
