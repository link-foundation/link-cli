namespace Foundation.Data.Doublets.Cli.ObjectStorage;

/// <summary>An S3 error: the <c>Code</c> and HTTP status the REST API answers with, and its message.</summary>
public sealed class S3Error : Exception
{
    public S3Error()
        : this("InternalError", 500, "An internal error occurred.")
    {
    }

    public S3Error(string message)
        : this("InternalError", 500, message)
    {
    }

    public S3Error(string message, Exception inner)
        : base(message, inner)
    {
        Code = "InternalError";
        Status = 500;
    }

    public S3Error(string code, int status, string message)
        : base(message)
    {
        Code = code;
        Status = status;
    }

    /// <summary>The S3 error code, such as <c>NoSuchKey</c>.</summary>
    public string Code { get; }

    /// <summary>The HTTP status, such as 404.</summary>
    public int Status { get; }

    /// <summary>Whether the request was at fault (a 4xx status), not the store.</summary>
    public bool IsClientError => Status is >= 400 and < 500;

    /// <summary>Headers the error response carries, such as <c>x-amz-delete-marker</c>.</summary>
    public List<(string Name, string Value)> Headers { get; } = [];

    /// <summary>Adds a response header; returns this error.</summary>
    public S3Error WithHeader(string name, string value)
    {
        Headers.Add((name, value));
        return this;
    }

    public override string ToString() => $"{Code} ({Status}): {Message}";

    public static S3Error NoSuchBucket() => new("NoSuchBucket", 404, "The specified bucket does not exist");

    public static S3Error NoSuchKey() => new("NoSuchKey", 404, "The specified key does not exist.");

    public static S3Error NoSuchUpload() => new("NoSuchUpload", 404, "The specified multipart upload does not exist.");

    public static S3Error BucketExists() => new(
        "BucketAlreadyOwnedByYou",
        409,
        "Your previous request to create the named bucket succeeded and you already own it.");

    public static S3Error BucketNotEmpty() => new("BucketNotEmpty", 409, "The bucket you tried to delete is not empty");

    public static S3Error InvalidBucketName() => new("InvalidBucketName", 400, "The specified bucket is not valid.");

    public static S3Error PreconditionFailed() => new(
        "PreconditionFailed",
        412,
        "At least one of the pre-conditions you specified did not hold");

    public static S3Error InvalidArgument(string message) => new("InvalidArgument", 400, message);

    public static S3Error InvalidPart(string message) => new("InvalidPart", 400, message);

    public static S3Error NotImplemented(string message) => new("NotImplemented", 501, message);

    public static S3Error Unavailable(string message) => new("ServiceUnavailable", 503, message);

    public static S3Error Internal(string message) => new("InternalError", 500, message);

    /// <summary>
    /// <paramref name="error"/> as an S3 error: itself when it is one, an <c>InternalError</c> (500) otherwise.
    /// </summary>
    public static S3Error From(Exception error)
    {
        ArgumentNullException.ThrowIfNull(error);
        return error as S3Error ?? new S3Error(error.Message, error);
    }
}
