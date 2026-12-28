// STA PowerShell is used to show the native Explorer dialog. The placeholders
// keep the IFileDialog vtable aligned for the methods this picker calls.
export const windowsFolderDialog = String.raw`
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public static class AstandFolderDialog
{
    private const uint FOS_PICKFOLDERS = 0x20;
    private const uint FOS_FORCEFILESYSTEM = 0x40;
    private const uint SIGDN_FILESYSPATH = 0x80058000;
    private const int Cancelled = unchecked((int)0x800704C7);

    [ComImport, Guid("42f85136-db7e-439c-85f1-e4075d135fc8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IFileOpenDialog
    {
        [PreserveSig] int Show(IntPtr owner);
        void SetFileTypes();
        void SetFileTypeIndex();
        void GetFileTypeIndex();
        void Advise();
        void Unadvise();
        void SetOptions(uint options);
        void GetOptions(out uint options);
        void SetDefaultFolder();
        void SetFolder();
        void GetFolder();
        void GetCurrentSelection();
        void SetFileName();
        void GetFileName();
        void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string title);
        void SetOkButtonLabel();
        void SetFileNameLabel();
        void GetResult(out IShellItem result);
    }

    [ComImport, Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IShellItem
    {
        void BindToHandler();
        void GetParent();
        void GetDisplayName(uint kind, out IntPtr name);
    }

    public static string Pick()
    {
        var clsid = new Guid("dc1c5a9c-e88a-4dde-a5a1-60f82a20aef7");
        var dialog = (IFileOpenDialog)Activator.CreateInstance(Type.GetTypeFromCLSID(clsid, true));
        try
        {
            uint options;
            dialog.GetOptions(out options);
            dialog.SetOptions(options | FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM);
            dialog.SetTitle("A.stand - Select a plugin folder");
            int result = dialog.Show(IntPtr.Zero);
            if (result == Cancelled) return "";
            Marshal.ThrowExceptionForHR(result);
            IShellItem item;
            dialog.GetResult(out item);
            try
            {
                IntPtr displayName;
                item.GetDisplayName(SIGDN_FILESYSPATH, out displayName);
                try { return Marshal.PtrToStringUni(displayName); }
                finally { Marshal.FreeCoTaskMem(displayName); }
            }
            finally { Marshal.ReleaseComObject(item); }
        }
        finally { Marshal.ReleaseComObject(dialog); }
    }
}
"@
[Console]::Out.Write([AstandFolderDialog]::Pick())
`;
