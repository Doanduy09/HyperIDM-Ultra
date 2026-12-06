//go:build !windows

// [VERIFIED-GOLDEN: part1-native-turbo-unix-sparse | 2026-12-06 | DO NOT MODIFY UNLESS TARGETED]
package main

import (
	"os"
)

func setSparseFile(_ *os.File) error {
	// APFS / ext4 / XFS create sparse holes automatically on ftruncate without ioctl.
	return nil
}

func renameWithRetry(oldPath, newPath string) error {
	return os.Rename(oldPath, newPath)
}

func openFileShared(filePath string, create bool, truncate bool) (*os.File, error) {
	flags := os.O_RDWR
	if create {
		flags |= os.O_CREATE
	}
	if truncate {
		flags |= os.O_TRUNC
	}
	return os.OpenFile(filePath, flags, 0o644)
}

func openFileExclusiveShared(filePath string) (*os.File, error) {
	return os.OpenFile(filePath, os.O_RDWR|os.O_CREATE|os.O_EXCL, 0o644)
}
// [/VERIFIED-GOLDEN]
