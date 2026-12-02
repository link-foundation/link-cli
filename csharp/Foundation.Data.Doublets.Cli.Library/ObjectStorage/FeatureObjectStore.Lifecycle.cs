using System.Text;

namespace Foundation.Data.Doublets.Cli.ObjectStorage;

/// <summary>The lifecycle rules (features specification, section 2.4).</summary>
public sealed partial class FeatureObjectStore
{
    private long _lastLifecycle = long.MinValue;

    /// <summary>Runs the lifecycle rules when at least <see cref="LifecycleEvery"/> ms passed since the last run.</summary>
    private void RunLifecycleWhenDue()
    {
        var now = Clock();
        if (_lastLifecycle != long.MinValue && now - _lastLifecycle < LifecycleEvery)
        {
            return;
        }
        _lastLifecycle = now;
        RunLifecycle(now);
    }

    /// <summary>Applies the enabled rules of every bucket that has a lifecycle configuration, at time <paramref name="now"/>.</summary>
    public void RunLifecycle(long now)
    {
        foreach (var bucket in Inner.ListBuckets())
        {
            try
            {
                LifecycleConfiguration configuration;
                try
                {
                    var (_, data) = Inner.ReadObject(bucket.Name, ClinkMeta.ConfigKey("lifecycle"), null);
                    configuration = LifecycleConfiguration.Parse(Encoding.UTF8.GetString(data));
                }
                catch (S3Error error) when (ClinkMeta.IsNoSuchKey(error) || error.Code == "NoSuchBucket")
                {
                    continue;
                }
                foreach (var rule in configuration.Rules.Where(rule => rule.Enabled))
                {
                    Apply(bucket.Name, rule, now);
                }
            }
            catch (S3Error error)
            {
                DiagnosticOutput.WriteErrorLine($"clink s3: lifecycle of bucket {bucket.Name} failed: {error.Message}");
            }
        }
    }

    private IReadOnlyList<(string Key, string Value)> TagsOf(string bucket, ObjectVersion version)
    {
        var info = version.Info;
        if (info.Meta.User.Count == 0)
        {
            info = Inner.HeadObject(bucket, version.StoredKey);
        }
        return ObjectTags.Decode(ClinkMeta.Get(info.Meta, ClinkMeta.Tagging));
    }

    private bool Matches(string bucket, LifecycleRule rule, ObjectVersion version) =>
        rule.Matches(version.Key, rule.Tags.Count == 0 ? [] : TagsOf(bucket, version), version.Info.Size);

    private void Apply(string bucket, LifecycleRule rule, long now)
    {
        var day = Math.Max(1, LifecycleDay);
        if (rule.ExpirationDays is not null || rule.ExpirationDate is not null || rule.ExpiredObjectDeleteMarker || rule.NoncurrentDays is not null)
        {
            var versions = ListVersions(bucket, rule.Prefix).Where(version => !ClinkMeta.IsReserved(version.Key));
            foreach (var group in versions.GroupBy(version => version.Key, StringComparer.Ordinal))
            {
                ApplyToKey(bucket, rule, group.ToList(), now, day);
            }
        }
        if (rule.AbortDays is { } abortDays)
        {
            foreach (var upload in Inner.ListUploads(bucket))
            {
                if (upload.Key.StartsWith(rule.Prefix, StringComparison.Ordinal) && now - upload.Initiated >= abortDays * day)
                {
                    Inner.AbortUpload(bucket, upload.Key, upload.UploadId);
                }
            }
        }
    }

    private void ApplyToKey(string bucket, LifecycleRule rule, List<ObjectVersion> versions, long now, long day)
    {
        if (versions.Count == 0)
        {
            return;
        }
        var latest = versions[0];
        if (!latest.Marker && Matches(bucket, rule, latest))
        {
            var expired = (rule.ExpirationDays is { } days && now - latest.Modified >= days * day)
                || (rule.ExpirationDate is { } date && now >= date);
            if (expired)
            {
                Delete(bucket, latest.Key, null);
                versions = VersionsOf(bucket, latest.Key);
                if (versions.Count == 0)
                {
                    return;
                }
                latest = versions[0];
            }
        }
        if (rule.NoncurrentDays is { } noncurrentDays)
        {
            var kept = 0;
            for (var at = 1; at < versions.Count; at++)
            {
                var version = versions[at];
                var since = versions[at - 1].Modified;
                if (!Matches(bucket, rule, version) || now - since < noncurrentDays * day)
                {
                    continue;
                }
                if (rule.NewerNoncurrentVersions is { } newer && kept < newer)
                {
                    kept++;
                    continue;
                }
                Delete(bucket, version.Key, version.VersionId);
            }
            versions = VersionsOf(bucket, latest.Key);
        }
        if (rule.ExpiredObjectDeleteMarker && versions is [{ Marker: true } only])
        {
            Delete(bucket, only.Key, only.VersionId);
        }
    }
}
