
/** STS uses COS prefix resources. Encode the complete Policy at the API boundary. */
export function cosObjectSessionPolicy(scope) {
  if (!scope || typeof scope.bucket !== 'string' || typeof scope.region !== 'string' || typeof scope.prefix !== 'string' ||
      (scope.versionInventory !== undefined && typeof scope.versionInventory !== 'boolean'))
    throw Error('COS_SESSION_SCOPE_INVALID');
  const bucket = /^([a-z0-9](?:[a-z0-9-]*[a-z0-9])?)-(\d+)$/.exec(scope.bucket);
  if (!bucket || !/^[a-z]{2}-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(scope.region) ||
      !scope.prefix.endsWith('/') || scope.prefix.startsWith('/') ||
      /[\\*?\x00-\x1f\x7f]/.test(scope.prefix) ||
      scope.prefix.slice(0, -1).split('/').some(part => !part || part === '.' || part === '..'))
    throw Error('COS_SESSION_SCOPE_INVALID');
  const resource = `qcs::cos:${scope.region}:uid/${bucket[2]}:prefix//${bucket[2]}/${bucket[1]}/`;
  const policy = {
    version: '2.0',
    statement: [
      {
        effect: 'allow',
        action: ['name/cos:PutObject', 'name/cos:GetObject', 'name/cos:HeadObject', 'name/cos:DeleteObject',
          'name/cos:InitiateMultipartUpload', 'name/cos:UploadPart', 'name/cos:ListParts',
          'name/cos:CompleteMultipartUpload', 'name/cos:AbortMultipartUpload'],
        resource: [resource + scope.prefix + '*'],
      },
      {
        effect: 'allow',
        action: ['name/cos:GetBucket'],
        resource: [resource + scope.prefix],
      },
      {
        effect: 'allow',
        action: ['name/cos:ListMultipartUploads'],
        resource: [resource + scope.prefix + '*'],
      },
    ],
  };
  if (scope.versionInventory) policy.statement.push({
    effect: 'allow',
    action: ['name/cos:GetBucketObjectVersions'],
    resource: [resource + scope.prefix],
  });
  return policy;
}

export function encodeCosFederationPolicy(policy) {
  return encodeURIComponent(JSON.stringify(policy));
}
