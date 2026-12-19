using System.CommandLine;
using Foundation.Data.Doublets.Cli;
using Foundation.Data.Doublets.Cli.Graphql;
using Foundation.Data.Doublets.Cli.Ipc;
using Foundation.Data.Doublets.Cli.Protocol;
using Link.Foundation.Links.Notation;
using Link.Foundation.Links.Notation.Binary;
using Platform.Data;
using Platform.Data.Doublets;

using static Foundation.Data.Doublets.Cli.ChangesSimplifier;
using static Foundation.Data.Doublets.Cli.CliIo;
using DoubletLink = Platform.Data.Doublets.Link<uint>;
using QueryProcessor = Foundation.Data.Doublets.Cli.AdvancedMixedQueryProcessor;

const string defaultDatabaseFilename = "db.links";

var dbOption = new Option<string>("--db", "--data-source", "--data", "-d")
{
    Description = "Path to the links database file",
    DefaultValueFactory = _ => defaultDatabaseFilename
};

var queryOption = new Option<string?>("--query", "--apply", "--do", "-q")
{
    Description = "LiNo query for CRUD operation"
};

var queryArgument = new Argument<string?>("query")
{
    Description = "LiNo query for CRUD operation",
    Arity = ArgumentArity.ZeroOrOne
};

var traceOption = new Option<bool>("--trace", "-t")
{
    Description = "Enable trace (verbose output), including each transport event of --serve, --connect and --forward (as CLINK_IPC_TRACE=1 does)",
    DefaultValueFactory = _ => false
};

var autoCreateMissingReferencesOption = new Option<bool>("--auto-create-missing-references")
{
    Description = "Create missing numeric and named references as self-referential point links",
    DefaultValueFactory = _ => false
};

var structureOption = new Option<uint?>("--structure", "-s")
{
    Description = "ID of the link to format its structure"
};

var beforeOption = new Option<bool>("--before", "-b")
{
    Description = "Print the state of the database before applying changes",
    DefaultValueFactory = _ => false
};

var changesOption = new Option<bool>("--changes", "-c")
{
    Description = "Print the changes applied by the query",
    DefaultValueFactory = _ => false
};

var afterOption = new Option<bool>("--after", "--links", "-a")
{
    Description = "Print the state of the database after applying changes",
    DefaultValueFactory = _ => false
};

var outputOption = new Option<string?>("--out", "--lino-output", "--export")
{
    Description = "Path to write the complete database as a LiNo file"
};

var alwaysOption = new Option<bool>("--always")
{
    Description = "Store the query as an always-on persistent transformation trigger",
    DefaultValueFactory = _ => false
};

var onceOption = new Option<bool>("--once")
{
    Description = "Store the query as a persistent transformation trigger that deletes itself after it fires",
    DefaultValueFactory = _ => false
};

var neverOption = new Option<bool>("--never")
{
    Description = "Remove stored persistent transformation triggers matching the query",
    DefaultValueFactory = _ => false
};

var triggersOption = new Option<bool>("--triggers")
{
    Description = "Enable persistent transformation triggers for this command",
    DefaultValueFactory = _ => false
};

var triggersFileOption = new Option<string?>("--triggers-file")
{
    Description = "Path to the persistent transformation trigger links database"
};

var embedTriggersOption = new Option<bool>("--embed-triggers")
{
    Description = "Store persistent transformation triggers directly in the main links database",
    DefaultValueFactory = _ => false
};

var (inputOption, inputMaxDepthOption, binaryInputOption, binaryOutputOption) = ImportOptions();

var transactionsOption = new Option<bool>("--transactions")
{
    Description = "Enable the transactions layer (default log path: <db>.transitions.log)",
    DefaultValueFactory = _ => false
};

var transactionsFileOption = new Option<string?>("--transactions-file")
{
    Description = "Path to the transitions log store (default: <db>.transitions.log). Implies --transactions."
};

var commitModeOption = new Option<string?>("--commit-mode")
{
    Description = "Choose 'sync' or 'async' commits (default: sync). Implies --transactions."
};

var retentionOption = new Option<string?>("--retention")
{
    Description = "Log retention policy: 'infinite', 'sized:<n>', or 'chunked:<n>:<dir>'. Implies --transactions."
};

var vcOption = new Option<bool>("--vc")
{
    Description = "Enable the version-control decorator (implies --transactions)",
    DefaultValueFactory = _ => false
};

var vcFileOption = new Option<string?>("--vc-file")
{
    Description = "Path to the version-control branches store (default: <db>.versioncontrol.links)"
};

var branchOption = new Option<string?>("--branch")
{
    Description = "Switch to a branch (creating it if --branch-from is also passed). Implies --vc."
};

var branchFromOption = new Option<long?>("--branch-from")
{
    Description = "When creating a branch with --branch, fork from this sequence point."
};

var checkoutOption = new Option<string?>("--checkout")
{
    Description = "Time-travel to a specific transition sequence or named tag. Implies --vc."
};

var tagOption = new Option<string?>("--tag")
{
    Description = "Create a tag as 'name' (current head) or 'name=<sequence-or-tag>'. Uses the first '=' whose suffix resolves. Implies --vc."
};

var listBranchesOption = new Option<bool>("--list-branches")
{
    Description = "List version-control branches and exit.",
    DefaultValueFactory = _ => false
};

var listTagsOption = new Option<bool>("--list-tags")
{
    Description = "List version-control tags and exit.",
    DefaultValueFactory = _ => false
};

var logOption = new Option<bool>("--log")
{
    Description = "Print the transitions log and exit. Implies --transactions.",
    DefaultValueFactory = _ => false
};

var serveOption = new Option<string[]>("--serve")
{
    Description = "Serve the database on an endpoint until stopped: a TCP address (e.g. 127.0.0.1:7878, port 0 picks a free port) "
        + "or KIND:ADDRESS for another transport, such as unix:/tmp/links.sock, pipe:NAME, fifo:DIR, shm:DIR, mmap:DIR, file:DIR, "
        + "signal:DIR, mq:DIR, sysvmq:DIR, udp:HOST:PORT, stdio, mailslot:DIR, copydata:DIR or alpc:DIR "
        + "(see docs/protocol/ipc-transports-v1.md); repeat it to serve one store on several endpoints at once. "
        + "Each message may use the text or the binary LiNo protocol",
    Arity = ArgumentArity.OneOrMore,
    AllowMultipleArgumentsPerToken = false,
};

var forwardOption = new Option<string?>("--forward")
{
    Description = "With --serve: relay every connection, byte for byte, to this endpoint instead of serving a database (stacks transports)"
};

var connectOption = new Option<string?>("--connect")
{
    Description = "Send the query to a clink server on a --serve endpoint (e.g. 127.0.0.1:7878 or shm:/tmp/links) instead of opening a database; an empty query reads every link"
};

var protocolOption = new Option<string?>("--protocol")
{
    Description = "Wire protocol: 'text' or 'binary' with --connect (default: text), 'any', 'text' or 'binary' with --serve (default: any)"
};

var externalReferencesOption = new Option<bool>("--external-references")
{
    Description = "Binary protocol: send numbers as external references (implies --protocol binary)",
    DefaultValueFactory = _ => false
};

var arityOption = new Option<string?>("--arity")
{
    Description = "Binary protocol: link lengths to use, 'n', 'min..max' or 'min..' (default: 2, doublets only; e.g. 2..3 adds triplets, 1.. any length; implies --protocol binary)"
};

var packedWidthsOption = new Option<bool>("--packed-widths")
{
    Description = "Binary protocol: give each section of links the narrowest reference width it needs instead of one width for the whole packet (implies --protocol binary)",
    DefaultValueFactory = _ => false
};

var graphql = new GraphqlCommand();
var s3 = new CliS3();
var storeLocks = new CliStoreLocks();
var migrationOptions = new CliMigrations();

var tripletsOption = new Option<bool>("--triplets")
{
    Description = "With --serve: read every request as triplets, (create: (type from to)), (each: (index type from to)) and three-part substitutions, over this store of doublets; without it, every request is about doublets",
    DefaultValueFactory = _ => false
};

var permissionsOption = new Option<string?>("--permissions")
{
    Description = "Check every read and write against permission rules stored as links: 'self' (rules in the data) or a links file of rules; without it, nothing is checked"
};

var subjectOption = new Option<string?>("--subject")
{
    Description = "The subject (a link index or name) queries run as with --permissions, and the subject of --serve connections before (auth: token) (default: 0, a guest)"
};

var tokensOption = new Option<string?>("--tokens")
{
    Description = "The token table of (auth: token) for --serve, --grant-token and --revoke-token: 'self' (tokens in the data) or a links file"
};

var grantTokenOption = new Option<string?>("--grant-token")
{
    Description = "Let a token authenticate as --subject in the --tokens table, then exit"
};

var revokeTokenOption = new Option<string?>("--revoke-token")
{
    Description = "Forget a token of the --tokens table, then exit"
};

var tokenOption = new Option<string?>("--token")
{
    Description = "With --connect: authenticate with (auth: token) before sending the query"
};

var rootCommand = new RootCommand("LiNo CLI Tool for managing links data store");
rootCommand.Options.Add(dbOption);
migrationOptions.AddTo(rootCommand);
rootCommand.Options.Add(queryOption);
rootCommand.Arguments.Add(queryArgument);
rootCommand.Options.Add(traceOption);
rootCommand.Options.Add(autoCreateMissingReferencesOption);
rootCommand.Options.Add(structureOption);
rootCommand.Options.Add(beforeOption);
rootCommand.Options.Add(changesOption);
rootCommand.Options.Add(afterOption);
rootCommand.Options.Add(alwaysOption);
rootCommand.Options.Add(onceOption);
rootCommand.Options.Add(neverOption);
rootCommand.Options.Add(triggersOption);
rootCommand.Options.Add(triggersFileOption);
rootCommand.Options.Add(embedTriggersOption);
rootCommand.Options.Add(inputOption);
rootCommand.Options.Add(inputMaxDepthOption);
rootCommand.Options.Add(outputOption);
rootCommand.Options.Add(binaryInputOption);
rootCommand.Options.Add(binaryOutputOption);
rootCommand.Options.Add(transactionsOption);
rootCommand.Options.Add(transactionsFileOption);
rootCommand.Options.Add(commitModeOption);
rootCommand.Options.Add(retentionOption);
rootCommand.Options.Add(vcOption);
rootCommand.Options.Add(vcFileOption);
rootCommand.Options.Add(branchOption);
rootCommand.Options.Add(branchFromOption);
rootCommand.Options.Add(checkoutOption);
rootCommand.Options.Add(tagOption);
rootCommand.Options.Add(listBranchesOption);
rootCommand.Options.Add(listTagsOption);
rootCommand.Options.Add(logOption);
rootCommand.Options.Add(serveOption);
rootCommand.Options.Add(forwardOption);
rootCommand.Options.Add(connectOption);
rootCommand.Options.Add(protocolOption);
rootCommand.Options.Add(externalReferencesOption);
rootCommand.Options.Add(arityOption);
rootCommand.Options.Add(packedWidthsOption);
graphql.AddTo(rootCommand);
s3.AddTo(rootCommand);
storeLocks.AddTo(rootCommand);
rootCommand.Options.Add(tripletsOption);
rootCommand.Options.Add(permissionsOption);
rootCommand.Options.Add(subjectOption);
rootCommand.Options.Add(tokensOption);
rootCommand.Options.Add(grantTokenOption);
rootCommand.Options.Add(revokeTokenOption);
rootCommand.Options.Add(tokenOption);

rootCommand.SetAction(
  parseResult =>
  {
      var db = parseResult.GetValue(dbOption)!;
      var migration = migrationOptions.Read(parseResult, db);
      var queryOptionValue = parseResult.GetValue(queryOption) ?? "";
      var queryArgumentValue = parseResult.GetValue(queryArgument) ?? "";
      var trace = parseResult.GetValue(traceOption);
      var autoCreateMissingReferences = parseResult.GetValue(autoCreateMissingReferencesOption);
      var structure = parseResult.GetValue(structureOption);
      var before = parseResult.GetValue(beforeOption);
      var changes = parseResult.GetValue(changesOption);
      var after = parseResult.GetValue(afterOption);
      var always = parseResult.GetValue(alwaysOption);
      var once = parseResult.GetValue(onceOption);
      var never = parseResult.GetValue(neverOption);
      var triggers = parseResult.GetValue(triggersOption);
      var triggersFile = parseResult.GetValue(triggersFileOption);
      var embedTriggers = parseResult.GetValue(embedTriggersOption);
      var inputPath = parseResult.GetValue(inputOption);
      var inputMaxDepth = parseResult.GetValue(inputMaxDepthOption);
      var outputPath = parseResult.GetValue(outputOption);
      var binaryInputPath = parseResult.GetValue(binaryInputOption);
      var binaryOutputPath = parseResult.GetValue(binaryOutputOption);
      var transactionsFlag = parseResult.GetValue(transactionsOption);
      var transactionsPathRaw = parseResult.GetValue(transactionsFileOption);
      var commitModeRaw = parseResult.GetValue(commitModeOption);
      var retentionRaw = parseResult.GetValue(retentionOption);
      var vc = parseResult.GetValue(vcOption);
      var vcFile = parseResult.GetValue(vcFileOption);
      var branchName = parseResult.GetValue(branchOption);
      var branchFrom = parseResult.GetValue(branchFromOption);
      var checkoutPoint = parseResult.GetValue(checkoutOption);
      var tagSpec = parseResult.GetValue(tagOption);
      var listBranches = parseResult.GetValue(listBranchesOption);
      var listTags = parseResult.GetValue(listTagsOption);
      var showLog = parseResult.GetValue(logOption);
      var serveEndpoints = parseResult.GetValue(serveOption) ?? [];
      var forwardEndpoint = parseResult.GetValue(forwardOption);
      var connectAddress = parseResult.GetValue(connectOption);
      var protocolName = parseResult.GetValue(protocolOption)?.Trim();
      var permissionsSource = parseResult.GetValue(permissionsOption)?.Trim();
      var subjectText = parseResult.GetValue(subjectOption)?.Trim();
      var tokensSource = parseResult.GetValue(tokensOption)?.Trim();
      var grantToken = parseResult.GetValue(grantTokenOption);
      var revokeToken = parseResult.GetValue(revokeTokenOption);
      var clientToken = parseResult.GetValue(tokenOption);
      var arity = ArityRange.Doublets;
      if (parseResult.GetValue(arityOption) is { } arityText
          && !ArityRange.TryParse(arityText.Trim(), out arity, out var arityError))
      {
          Console.Error.WriteLine($"invalid value for '--arity': {arityError}");
          return 1;
      }
      var binaryOptions = new BinaryLinoOptions
      {
          ExternalReferences = parseResult.GetValue(externalReferencesOption),
          Arity = arity,
          PackedWidths = parseResult.GetValue(packedWidthsOption),
      };

      var triggerCommandCount = new[] { always, once, never }.Count(value => value);
      if (triggerCommandCount > 1)
      {
          Console.Error.WriteLine("Only one of --always, --once, or --never can be used at a time.");
          return 1;
      }

      if (serveEndpoints.Length > 0 && connectAddress is not null)
      {
          Console.Error.WriteLine("--serve and --connect cannot be used together.");
          return 1;
      }

      if (migration.Requested && (forwardEndpoint is not null || connectAddress is not null))
      {
          Console.Error.WriteLine("Migration options apply to local stores.");
          return 1;
      }

      if (trace)
      {
          IpcTransports.SetTrace(true);
      }

      if (forwardEndpoint is not null)
      {
          var hasQuery = !string.IsNullOrWhiteSpace(queryOptionValue) || !string.IsNullOrWhiteSpace(queryArgumentValue);
          return CliServe.RunRelay(serveEndpoints, forwardEndpoint, hasQuery, graphql.Enabled(parseResult), trace);
      }

      if (s3.UsesVolume(parseResult))
      {
          return s3.RunVolume(parseResult, serveEndpoints, graphql.Enabled(parseResult), !string.IsNullOrWhiteSpace(queryOptionValue) || !string.IsNullOrWhiteSpace(queryArgumentValue));
      }

      if (connectAddress is not null)
      {
          var clientQuery = !string.IsNullOrWhiteSpace(queryOptionValue) ? queryOptionValue : queryArgumentValue;
          return RunClient(connectAddress, protocolName, binaryOptions, clientQuery, clientToken);
      }

      var vcRequested = vc
        || !string.IsNullOrWhiteSpace(vcFile)
        || !string.IsNullOrWhiteSpace(branchName)
        || branchFrom.HasValue
        || !string.IsNullOrWhiteSpace(checkoutPoint)
        || !string.IsNullOrWhiteSpace(tagSpec)
        || listBranches
        || listTags;

      var transactionsRequested = transactionsFlag
        || !string.IsNullOrWhiteSpace(transactionsPathRaw)
        || !string.IsNullOrWhiteSpace(commitModeRaw)
        || !string.IsNullOrWhiteSpace(retentionRaw)
        || showLog
        || vcRequested;

      CommitMode commitMode = CommitMode.Sync;
      if (!string.IsNullOrWhiteSpace(commitModeRaw))
      {
          if (commitModeRaw.Equals("sync", StringComparison.OrdinalIgnoreCase))
          {
              commitMode = CommitMode.Sync;
          }
          else if (commitModeRaw.Equals("async", StringComparison.OrdinalIgnoreCase))
          {
              commitMode = CommitMode.Async;
          }
          else
          {
              Console.Error.WriteLine($"Invalid --commit-mode value '{commitModeRaw}'. Use 'sync' or 'async'.");
              return 1;
          }
      }

      LogRetentionPolicy? retentionPolicy = null;
      if (!string.IsNullOrWhiteSpace(retentionRaw))
      {
          try
          {
              retentionPolicy = LogRetentionPolicy.Parse(retentionRaw);
          }
          catch (ArgumentException ex)
          {
              Console.Error.WriteLine($"Invalid --retention value: {ex.Message}");
              return 1;
          }
      }

      var defaultTriggersFile = PersistentTransformationDecorator.MakeTriggersDatabaseFilename(db);
      var effectiveTriggersFile = string.IsNullOrWhiteSpace(triggersFile) ? defaultTriggersFile : triggersFile;
      bool TransformationsEnabled() => always || once || never || triggers || embedTriggers
        || !string.IsNullOrWhiteSpace(triggersFile) || File.Exists(effectiveTriggersFile);
      // A first run initializes its files. Opening a permission policy can
      // also create marker links, so both paths take the lock exclusively.
      var readOnly = string.IsNullOrEmpty(queryOptionValue) && string.IsNullOrEmpty(queryArgumentValue)
        && inputPath is null && binaryInputPath is null && triggerCommandCount == 0 && serveEndpoints.Length == 0
        && grantToken is null && revokeToken is null && string.IsNullOrEmpty(permissionsSource)
        && !transactionsRequested && !migration.Enabled && CliStoreLocks.NamedStoreExists(db)
        && (embedTriggers || !TransformationsEnabled() || CliStoreLocks.NamedStoreExists(effectiveTriggersFile))
        && (string.IsNullOrEmpty(tokensSource) || tokensSource == "self" || CliStoreLocks.NamedStoreExists(tokensSource));
      IReadOnlyList<string> LockStores()
      {
          var managed = migration.Enabled;
          var journal = transactionsRequested || managed ? TransitionsJournal.MakeTransitionsLogFilename(db) : null;
          var versionStore = VersionControlDecorator.MakeVersionControlDatabaseFilename(db);
          return CliStoreLocks.LockedStores(db,
            string.IsNullOrWhiteSpace(transactionsPathRaw) ? journal : transactionsPathRaw,
            !string.IsNullOrWhiteSpace(vcFile) ? vcFile : vcRequested || (managed && File.Exists(versionStore)) ? versionStore : null,
            !embedTriggers && TransformationsEnabled() ? effectiveTriggersFile : triggersFile,
            tokensSource, permissionsSource);
      }
      // Held until the stores are disposed: the whole read-modify-write (#194).
      using var storeLock = storeLocks.Acquire(parseResult, LockStores(), readOnly, trace, out var lockExit, () => migration.Enabled, LockStores);
      if (lockExit is { } exitCode) return exitCode;
      CliMigrations.Runner? migrations;
      try
      {
          migrations = migration.Load(transactionsPathRaw, checkoutPoint is not null || branchName is not null || branchFrom.HasValue);
      }
      catch (Exception error) when (CliMigrations.IsMigrationError(error))
      {
          Console.Error.WriteLine($"Error: {error.Message}");
          return 1;
      }
      vcRequested |= migrations is not null && File.Exists(VersionControlDecorator.MakeVersionControlDatabaseFilename(db));
      transactionsRequested |= migrations is not null;
      readOnly &= !transactionsRequested;

      NamedTypesDecorator<uint> OpenNamedStore(string path) => readOnly
        ? NamedTypesDecorator<uint>.OpenReadOnly(path, trace)
        : new NamedTypesDecorator<uint>(path, trace);

      // Each layer borrows its stores. Dispose wrappers before their stores,
      // including when construction of a later layer fails.
      using var baseLinks = OpenNamedStore(db);
      INamedTypesLinks<uint> decoratedLinks = baseLinks;
      // The journal is an append-only text file whose size retention bounds;
      // a links-backed journal older versions wrote is imported once (#195).
      using var transitionsStore = transactionsRequested
        ? TransitionsJournal.Open(db, transactionsPathRaw, trace)
        : null;
      var batchWrites = serveEndpoints.Length == 0 && grantToken is null && revokeToken is null
        && (inputPath is not null || binaryInputPath is not null || !string.IsNullOrWhiteSpace(queryOptionValue) || !string.IsNullOrWhiteSpace(queryArgumentValue));
      var serverWrites = serveEndpoints.Length > 0 && !graphql.Enabled(parseResult) && !s3.Requested(parseResult);
      var useWriteAheadImage = batchWrites || serverWrites || migrations is not null;
      using var transactionsLinks = transitionsStore is not null
        ? new TransactionsDecorator(baseLinks, transitionsStore, useWriteAheadImage ? RowUndoPolicy.WriteAheadImage : RowUndoPolicy.Observed, retentionPolicy, commitMode, trace)
        : null;
      if (transactionsLinks is not null) decoratedLinks = transactionsLinks;

      using var vcBranchesStore = vcRequested
        ? new NamedTypesDecorator<uint>(!string.IsNullOrWhiteSpace(vcFile)
            ? vcFile : VersionControlDecorator.MakeVersionControlDatabaseFilename(db), trace)
        : null;
      using var vcLinks = vcBranchesStore is not null && transactionsLinks is not null
        ? new VersionControlDecorator(transactionsLinks, vcBranchesStore, trace)
        : null;
      if (vcLinks is not null) decoratedLinks = vcLinks;
      if (migrations is not null && transactionsLinks is not null)
      {
          try
          {
              Func<ITransaction<uint>> begin = vcLinks is null ? transactionsLinks.BeginTransaction : vcLinks.BeginTransaction;
              if (migrations.Run(transactionsLinks, decoratedLinks, begin, trace)) return 0;
          }
          catch (Exception error) when (CliMigrations.IsMigrationError(error))
          {
              Console.Error.WriteLine($"Error: {error.Message}");
              return 1;
          }
      }

      PersistentTransformationDecorator? persistentLinks = null;
      var persistentTransformationsEnabled = TransformationsEnabled();

      using var separateTriggersStore = persistentTransformationsEnabled && !embedTriggers
        ? OpenNamedStore(effectiveTriggersFile)
        : null;
      if (persistentTransformationsEnabled)
      {
          var triggerLinks = (INamedTypesLinks<uint>?)separateTriggersStore ?? (batchWrites || serverWrites ? decoratedLinks : baseLinks);
          persistentLinks = new PersistentTransformationDecorator(decoratedLinks, triggerLinks, trace)
          {
              AutoCreateMissingReferences = autoCreateMissingReferences
          };
          decoratedLinks = persistentLinks;
      }

      // `--permissions` (issue #149): the store as the subject sees it. The
      // rules live in the data (`self`) or in a links file of their own.
      NamedTypesDecorator<uint>? rulesStore = null;
      NamedTypesDecorator<uint>? tokensStore = null;
      PermissionPolicy<uint>? permissionPolicy = null;
      UndoableLinksDecorator<uint>? undoableLinks = null;
      INamedTypesLinks<uint> storeLinks = decoratedLinks;
      uint subject = 0;

      try
      {
          if (!string.IsNullOrWhiteSpace(subjectText) && !CliPermissions.TryResolveSubject(decoratedLinks, subjectText, out subject))
          {
              Console.Error.WriteLine($"Unknown subject '{subjectText}'.");
              return 1;
          }
          if (!string.IsNullOrWhiteSpace(tokensSource))
          {
              tokensStore = tokensSource == "self" ? null : OpenNamedStore(tokensSource);
          }
          else if (grantToken is not null || revokeToken is not null)
          {
              Console.Error.WriteLine("--grant-token and --revoke-token need --tokens.");
              return 1;
          }
          if (!string.IsNullOrWhiteSpace(permissionsSource))
          {
              if (always || once || never)
              {
                  // Triggers run below the view, as the store itself.
                  Console.Error.WriteLine("--always, --once and --never cannot be used with --permissions.");
                  return 1;
              }
              if (permissionsSource != "self")
              {
                  rulesStore = new NamedTypesDecorator<uint>(permissionsSource, trace);
              }
              permissionPolicy = new PermissionPolicy<uint>(decoratedLinks, rulesStore ?? decoratedLinks);
              if (serveEndpoints.Length == 0)
              {
                  undoableLinks = new UndoableLinksDecorator<uint>(decoratedLinks);
                  var subjectOfView = subject;
                  decoratedLinks = new PermissionsDecorator<uint>(undoableLinks, permissionPolicy, () => subjectOfView);
              }
          }
          return RunCli(transitionsStore);
      }
      finally
      {
          rulesStore?.Dispose();
          tokensStore?.Dispose();
          transactionsLinks?.Shutdown();
      }

      int RunCli(FileTransitionLog? journal)
      {
          if (vcLinks is not null)
          {
              if (!string.IsNullOrWhiteSpace(checkoutPoint))
              {
                  if (!TryResolveSequence(vcLinks, checkoutPoint, out var seq))
                  {
                      Console.Error.WriteLine($"Unknown checkout point '{checkoutPoint}'.");
                      return 1;
                  }
                  try
                  {
                      vcLinks.Checkout(seq);
                      if (trace) Console.WriteLine($"Checked out seq {seq} on branch '{vcLinks.CurrentBranch}'.");
                  }
                  catch (Exception ex)
                  {
                      Console.Error.WriteLine($"Error during --checkout: {ex.Message}");
                      return 1;
                  }
              }

              if (!string.IsNullOrWhiteSpace(branchName))
              {
                  var existing = vcLinks.ListBranches().Any(b => b.Name == branchName);
                  if (!existing)
                  {
                      try
                      {
                          vcLinks.Branch(branchName, branchFrom);
                          if (trace) Console.WriteLine($"Created branch '{branchName}'.");
                      }
                      catch (Exception ex)
                      {
                          Console.Error.WriteLine($"Error creating branch '{branchName}': {ex.Message}");
                          return 1;
                      }
                  }
                  try
                  {
                      vcLinks.SwitchBranch(branchName);
                      if (trace) Console.WriteLine($"Switched to branch '{branchName}'.");
                  }
                  catch (Exception ex)
                  {
                      Console.Error.WriteLine($"Error switching to branch '{branchName}': {ex.Message}");
                      return 1;
                  }
              }

              if (!string.IsNullOrWhiteSpace(tagSpec))
              {
                  var eq = tagSpec.IndexOf('=');
                  string tagName;
                  long? tagSeq = null;
                  if (eq < 0)
                  {
                      tagName = tagSpec;
                  }
                  else
                  {
                      var point = tagSpec.Substring(eq + 1);
                      var separator = eq;
                      long resolved;
                      // Preserve existing aliases before trying delimiters in
                      // the name: alias=release=0 may refer to tag release=0.
                      while (!TryResolveSequence(vcLinks, tagSpec.Substring(separator + 1), out resolved))
                      {
                          separator = tagSpec.IndexOf('=', separator + 1);
                          if (separator < 0)
                          {
                              Console.Error.WriteLine($"Unknown tag point '{point}'.");
                              return 1;
                          }
                      }
                      tagName = tagSpec.Substring(0, separator);
                      tagSeq = resolved;
                  }
                  try
                  {
                      vcLinks.Tag(tagName, tagSeq);
                      if (trace) Console.WriteLine($"Tagged '{tagName}' at seq {tagSeq ?? vcLinks.CurrentSequence}.");
                  }
                  catch (Exception ex)
                  {
                      Console.Error.WriteLine($"Error creating tag '{tagName}': {ex.Message}");
                      return 1;
                  }
              }

              if (listBranches)
              {
                  foreach (var info in vcLinks.ListBranches())
                  {
                      var marker = info.Name == vcLinks.CurrentBranch ? "*" : " ";
                      var parent = info.Parent ?? "-";
                      Console.WriteLine($"{marker} {info.Name}\tparent={parent}\tfork={info.ForkSeq}\thead={info.Head}");
                  }
                  return 0;
              }

              if (listTags)
              {
                  foreach (var tag in vcLinks.ListTags().OrderBy(t => t.Key, StringComparer.Ordinal))
                  {
                      Console.WriteLine($"{tag.Key}\t{tag.Value}");
                  }
                  return 0;
              }
          }

          if (showLog)
          {
              // --log itself requests the transactions layer.
              foreach (var transition in transactionsLinks!.Log)
              {
                  Console.WriteLine($"{transition.Sequence}\t{transition.Timestamp:O}\t{transition.Kind}\t{transition.TransactionId:N}\t({transition.Before.Index},{transition.Before.Source},{transition.Before.Target}) -> ({transition.After.Index},{transition.After.Source},{transition.After.Target})");
              }
              return 0;
          }

          if (grantToken is not null || revokeToken is not null)
          {
              return CliPermissions.RunTokens(new LinksTokenTable(tokensStore ?? storeLinks), subject, grantToken, revokeToken);
          }

          if (s3.Requested(parseResult))
          {
              // `--s3` (issue #216): the catalog as links in the store, as the store's other servers see it.
              var hasQuery = !string.IsNullOrWhiteSpace(queryOptionValue) || !string.IsNullOrWhiteSpace(queryArgumentValue);
              return s3.Run(parseResult, db, serveEndpoints, graphql.Enabled(parseResult), forwardEndpoint is not null,
                  hasQuery, decoratedLinks, baseLinks.SupportsDurableFlush ? baseLinks.Flush : null);
          }

          if (serveEndpoints.Length > 0)
          {
              return RunServer();
          }

          if (!batchWrites || transactionsLinks is null) return RunQueryPipeline();

          return RunTransactionBatch(journal!, transactionsLinks, vcLinks, RunQueryPipeline);
      }

      // `--serve`: serves decoratedLinks until the process is interrupted.
      int RunServer()
      {
          if (!string.IsNullOrWhiteSpace(queryOptionValue) || !string.IsNullOrWhiteSpace(queryArgumentValue))
          {
              Console.Error.WriteLine("--serve does not take a query; send queries with --connect.");
              return 1;
          }
          if (graphql.Enabled(parseResult))
          {
              return CliServe.GraphqlAddress(serveEndpoints) is { } graphqlAddress
                  ? graphql.Run(parseResult, graphqlAddress, decoratedLinks, permissionPolicy)
                  : 1;
          }
          AcceptedProtocols accept;
          switch (protocolName?.ToLowerInvariant())
          {
              case null or "any": accept = AcceptedProtocols.Any; break;
              case "text": accept = AcceptedProtocols.Text; break;
              case "binary": accept = AcceptedProtocols.Binary; break;
              default:
                  Console.Error.WriteLine($"Invalid --protocol value '{protocolName}'. Use 'any', 'text' or 'binary'.");
                  return 1;
          }
          var tokenTable = string.IsNullOrWhiteSpace(tokensSource) ? null : new LinksTokenTable(tokensStore ?? storeLinks);
          using var server = LinksServer.ListenAll(serveEndpoints, new LinksServerOptions
          {
              Trace = trace,
              AutoCreateMissingReferences = autoCreateMissingReferences,
              Accept = accept,
              Permissions = permissionPolicy,
              Subject = subject,
              Authenticate = tokenTable is null ? null : tokenTable.Authenticate,
              Triplets = parseResult.GetValue(tripletsOption),
          });
          using var stopSignals = new StopSignals(server.Shutdown);
          CliServe.PrintBanner(server.Endpoints);
          // The durable undo image protects each request until its commit decision is flushed.
          if (transitionsStore is not null) transitionsStore.SyncOnAppend = false;
          server.Serve(decoratedLinks);
          return 0;
      }

      bool TryResolveSequence(VersionControlDecorator vc, string point, out long sequence)
      {
          sequence = 0;
          if (string.IsNullOrWhiteSpace(point)) return false;
          if (long.TryParse(point, System.Globalization.NumberStyles.Integer, System.Globalization.CultureInfo.InvariantCulture, out var direct))
          {
              sequence = direct;
              return true;
          }
          if (vc.TryGetTag(point, out var tagSeq))
          {
              sequence = tagSeq;
              return true;
          }
          return false;
      }

      int RunQueryPipeline()
      {

          if (before)
          {
              PrintAllLinks(decoratedLinks);
          }

          if (!TryReadBinaryInput(decoratedLinks, binaryInputPath) || !TryReadLinoInput(decoratedLinks, inputPath, inputMaxDepth))
          {
              return 1;
          }

          if (structure.HasValue)
          {
              var linkId = structure.Value;
              try
              {
                  var structureFormatted = LinoDatabaseOutput.FormatStructure(decoratedLinks, linkId);
                  Console.WriteLine(structureFormatted);
              }
              catch (Exception ex)
              {
                  Console.Error.WriteLine($"Error formatting structure for link ID {linkId}: {ex.Message}");
                  return 1;
              }

              return TryWriteOutputs(decoratedLinks, outputPath, binaryOutputPath) ? 0 : 1;
          }

          var effectiveQuery = !string.IsNullOrWhiteSpace(queryOptionValue) ? queryOptionValue : queryArgumentValue;

          if ((always || once || never) && string.IsNullOrWhiteSpace(effectiveQuery))
          {
              Console.Error.WriteLine("--always, --once, and --never require a query.");
              return 1;
          }

          if (persistentLinks is not null && (always || once))
          {
              var kind = always ? PersistentTransformationKind.Always : PersistentTransformationKind.Once;
              var trigger = persistentLinks.StoreTrigger(kind, effectiveQuery);
              Console.WriteLine($"{kind} persistent transformation trigger stored: {trigger}");
              return TryWriteOutputs(decoratedLinks, outputPath, binaryOutputPath) ? 0 : 1;
          }

          if (persistentLinks is not null && never)
          {
              var removed = persistentLinks.RemoveTriggers(effectiveQuery);
              Console.WriteLine($"Persistent transformation triggers removed: {removed}");
              return TryWriteOutputs(decoratedLinks, outputPath, binaryOutputPath) ? 0 : 1;
          }

          var changesList = new List<(DoubletLink Before, DoubletLink After)>();

          if (!string.IsNullOrWhiteSpace(effectiveQuery))
          {
              var options = new QueryProcessor.Options
              {
                  Query = effectiveQuery,
                  Trace = trace,
                  AutoCreateMissingReferences = autoCreateMissingReferences,
                  ChangesHandler = (beforeLink, afterLink) =>
                  {
                      changesList.Add((new DoubletLink(beforeLink), new DoubletLink(afterLink)));
                      return decoratedLinks.Constants.Continue;
                  }
              };

              try
              {
                  // With --permissions a query is atomic: a failed one is undone whole.
                  CliPermissions.ProcessQuery(decoratedLinks, undoableLinks, options, changesList.Clear);
              }
              catch (Exception error) when (error is ParseException or InvalidOperationException
                  || (undoableLinks is not null && error is ArgumentException))
              {
                  var kind = error is ParseException ? "Parse error" : "Query error";
                  Console.Error.WriteLine($"Error: {kind}: {error.Message}");
                  if (trace)
                  {
                      Console.Error.WriteLine(error);
                  }
                  return 1;
              }
          }

          if (changes && changesList.Any())
          {
              if (trace)
              {
                  Console.WriteLine("[DEBUG] Raw changes before simplification:");
                  for (int i = 0; i < changesList.Count; i++)
                  {
                      var (beforeLink, afterLink) = changesList[i];
                      Console.WriteLine($"[DEBUG] {i + 1}. ({beforeLink.Index}: {beforeLink.Source} {beforeLink.Target}) -> ({afterLink.Index}: {afterLink.Source} {afterLink.Target})");
                  }
                  Console.WriteLine($"[DEBUG] Total raw changes: {changesList.Count}");
              }

              var simplifiedChanges = SimplifyChanges(changesList);

              if (trace)
              {
                  Console.WriteLine($"[DEBUG] Simplified changes count: {simplifiedChanges.Count()}");
              }

              foreach (var (linkBefore, linkAfter) in simplifiedChanges)
              {
                  PrintChange(decoratedLinks, linkBefore, linkAfter);
              }
          }

          if (after)
          {
              PrintAllLinks(decoratedLinks);
          }

          return TryWriteOutputs(decoratedLinks, outputPath, binaryOutputPath) ? 0 : 1;
      }
  }
);

return rootCommand.Parse(args).Invoke();
