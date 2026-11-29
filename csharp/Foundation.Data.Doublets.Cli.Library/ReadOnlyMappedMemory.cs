using System.IO.MemoryMappedFiles;
using Platform.Memory;

namespace Foundation.Data.Doublets.Cli;

/// <summary>A private view of an existing store. The allocator can update its header in
/// the view without changing the file, and can grow in memory for legacy metadata.</summary>
internal sealed class ReadOnlyMappedMemory : ResizableDirectMemoryBase
{
    private MemoryMappedViewAccessor? _view;
    private HeapResizableDirectMemory? _heap;

    internal ReadOnlyMappedMemory(string path)
    {
        using var file = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read);
        var size = file.Length;
        if (size == 0) throw new InvalidDataException($"Store '{path}' is empty.");
        using var mapping = MemoryMappedFile.CreateFromFile(file, null, size,
            MemoryMappedFileAccess.CopyOnWrite, HandleInheritability.None, leaveOpen: true);
        _view = mapping.CreateViewAccessor(0, size, MemoryMappedFileAccess.CopyOnWrite);
        ReservedCapacity = size;
        UsedCapacity = size;
    }

    protected override string ObjectName => nameof(ReadOnlyMappedMemory);

    protected override unsafe void OnReservedCapacityChanged(long oldReservedCapacity, long newReservedCapacity)
    {
        if (oldReservedCapacity == 0)
        {
            Pointer = _view!.SafeMemoryMappedViewHandle.DangerousGetHandle();
            return;
        }
        if (_heap is null)
        {
            _heap = new HeapResizableDirectMemory(newReservedCapacity);
            Buffer.MemoryCopy((void*)Pointer, (void*)_heap.Pointer, newReservedCapacity, UsedCapacity);
            _heap.UsedCapacity = UsedCapacity;
            _view!.Dispose();
            _view = null;
        }
        else
        {
            _heap.UsedCapacity = UsedCapacity;
            _heap.ReservedCapacity = newReservedCapacity;
        }
        Pointer = _heap.Pointer;
    }

    protected override void DisposePointer(IntPtr pointer, long usedCapacity)
    {
        _view?.Dispose();
        _heap?.Dispose();
    }
}
