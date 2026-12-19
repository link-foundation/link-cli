namespace Foundation.Data.Doublets.Cli;

/// <summary>Apply version commands in CLI order before running a local query.</summary>
internal static class CliVersionControl
{
    // A list command or a failed operation ends the invocation. Otherwise continue.
    internal static int? Run(VersionControlDecorator vcLinks, string? checkoutPoint, string? branchName,
        long? branchFrom, string? tagSpec, bool listBranches, bool listTags, bool trace)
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
                if (trace) DiagnosticOutput.WriteLine($"Checked out seq {seq} on branch '{vcLinks.CurrentBranch}'.");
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
                    if (trace) DiagnosticOutput.WriteLine($"Created branch '{branchName}'.");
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
                if (trace) DiagnosticOutput.WriteLine($"Switched to branch '{branchName}'.");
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
                if (trace) DiagnosticOutput.WriteLine($"Tagged '{tagName}' at seq {tagSeq ?? vcLinks.CurrentSequence}.");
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
        return null;
    }

    private static bool TryResolveSequence(VersionControlDecorator vc, string point, out long sequence)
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
}
