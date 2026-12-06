//go:build windows

// [VERIFIED-GOLDEN: part1-native-turbo-win32-sparse | 2026-12-06 | DO NOT MODIFY UNLESS TARGETED]
package main

import (
	"os"
	"syscall"
	"time"
	"unsafe"
)

const fsctlSetSparse = 0x000900C4

// setSparseFile marks an NTFS file handle sparse via Win32 DeviceIoControl (~0.1ms, zero process spawn).
// Must be called BEFORE Truncate(totalSize) so NTFS never synchronously zero-fills multi-GB allocations.
// Gracefully ignored on exFAT / FAT32 / SMB where FSCTL_SET_SPARSE returns ERROR_INVALID_FUNCTION.
func setSparseFile(f *os.File) error {
	if f == nil {
		return nil
	}
	var bytesReturned uint32
	err := syscall.DeviceIoControl(
		syscall.Handle(f.Fd()),
		fsctlSetSparse,
		nil,
		0,
		nil,
		0,
		&bytesReturned,
		nil,
	)
	if err != nil {
		// Non-NTFS volumes return ERROR_INVALID_FUNCTION (1) or ERROR_NOT_SUPPORTED (50); treat as non-fatal.
		if errno, ok := err.(syscall.Errno); ok && (errno == 1 || errno == 50) {
			return nil
		}
		return err
	}
	return nil
}

// renameWithRetry handles transient Windows Defender / Explorer oplock ERROR_SHARING_VIOLATION on atomic rename.
func renameWithRetry(oldPath, newPath string) error {
	delays := []time.Duration{
		25 * time.Millisecond,
		50 * time.Millisecond,
		100 * time.Millisecond,
		200 * time.Millisecond,
		400 * time.Millisecond,
	}
	var lastErr error
	for attempt := 0; attempt <= len(delays); attempt++ {
		if err := os.Rename(oldPath, newPath); err == nil {
			return nil
		} else {
			lastErr = err
			if attempt < len(delays) {
				time.Sleep(delays[attempt])
			}
		}
	}
	return lastErr
}

// openSharedReadWrite opens an existing or new file on Windows with FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE
// so Defender/Explorer/rename/unlink operations do not fail with sharing violations.
func openFileShared(filePath string, create bool, truncate bool) (*os.File, error) {
	pathPtr, err := syscall.UTF16PtrFromString(filePath)
	if err != nil {
		return nil, err
	}
	var disp uint32 = syscall.OPEN_EXISTING
	if create {
		if truncate {
			disp = syscall.CREATE_ALWAYS
		} else {
			disp = syscall.OPEN_ALWAYS
		}
	}
	access := uint32(syscall.GENERIC_READ | syscall.GENERIC_WRITE)
	share := uint32(syscall.FILE_SHARE_READ | syscall.FILE_SHARE_WRITE | syscall.FILE_SHARE_DELETE)
	h, err := syscall.CreateFile(
		pathPtr,
		access,
		share,
		nil,
		disp,
		syscall.FILE_ATTRIBUTE_NORMAL,
		0,
	)
	if err != nil {
		return nil, &os.PathError{Op: "open", Path: filePath, Err: err}
	}
	_ = unsafe.Sizeof(h)
	return os.NewFile(uintptr(h), filePath), nil
}

// openFileExclusiveShared atomically creates a brand-new file (CREATE_NEW) with shared access flags,
// preventing concurrent processes from clobbering each other's output.
func openFileExclusiveShared(filePath string) (*os.File, error) {
	pathPtr, err := syscall.UTF16PtrFromString(filePath)
	if err != nil {
		return nil, err
	}
	access := uint32(syscall.GENERIC_READ | syscall.GENERIC_WRITE)
	share := uint32(syscall.FILE_SHARE_READ | syscall.FILE_SHARE_WRITE | syscall.FILE_SHARE_DELETE)
	h, err := syscall.CreateFile(
		pathPtr,
		access,
		share,
		nil,
		syscall.CREATE_NEW,
		syscall.FILE_ATTRIBUTE_NORMAL,
		0,
	)
	if err != nil {
		return nil, &os.PathError{Op: "open", Path: filePath, Err: err}
	}
	_ = unsafe.Sizeof(h)
	return os.NewFile(uintptr(h), filePath), nil
}
// [/VERIFIED-GOLDEN]
