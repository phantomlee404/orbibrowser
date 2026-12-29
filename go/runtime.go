package orbibrowser

import (
	"context"
	"errors"
	"os"
	"path/filepath"
)

type runtimeSelection struct {
	executable string
	platform   string
}

func requestedKernelVersion(selection, channel string) string {
	if item, err := selectRelease(selection, channel); err == nil {
		return item.Version
	}
	return selection
}

// prepareRuntime mirrors the JavaScript and Python preflight: read environment
// metadata, resolve the kernel patch line, install it, persist metadata and
// download/verify the target platform fonts before the browser starts.
func prepareRuntime(o Options, directory string, temporary bool) (runtimeSelection, error) {
	return prepareWith(nil, o, directory, temporary)
}

func prepareWith(ctx context.Context, o Options, directory string, temporary bool) (runtimeSelection, error) {
	requestedPlatform := o.Platform
	if requestedPlatform != "" && !validTargetPlatform(requestedPlatform) {
		return runtimeSelection{}, errors.New("INVALID_TARGET_PLATFORM")
	}
	channel := o.ReleaseChannel
	if channel == "" {
		channel = "stable"
	}
	if channel != "stable" && channel != "preview" {
		return runtimeSelection{}, errors.New("INVALID_RELEASE_CHANNEL")
	}
	requested := o.BrowserVersion
	if requested != "" && !kernelVersionPattern.MatchString(requested) && !kernelMajorPattern.MatchString(requested) {
		return runtimeSelection{}, errors.New("INVALID_KERNEL_VERSION")
	}

	var environment *Environment
	var err error
	if !temporary {
		environment, err = readEnvironment(directory)
		if err != nil {
			return runtimeSelection{}, err
		}
		if environment != nil && requestedPlatform != "" && requestedPlatform != environment.TargetPlatform {
			return runtimeSelection{}, errors.New("PROFILE_INPUT_MISMATCH")
		}
	}
	targetPlatform := ""
	if environment != nil {
		targetPlatform = environment.TargetPlatform
	}
	if targetPlatform == "" && requestedPlatform != "" {
		targetPlatform = requestedPlatform
	}
	if targetPlatform == "" && !temporary {
		targetPlatform, err = identityTargetPlatform(directory)
		if err != nil {
			return runtimeSelection{}, err
		}
	}
	if targetPlatform == "" {
		targetPlatform = defaultTargetPlatform()
	}

	var legacy *legacyKernel
	legacyExists := false
	if environment == nil && !temporary {
		legacy, legacyExists = legacyKernelVersion(directory)
		if legacyExists && legacy == nil {
			return runtimeSelection{}, errors.New("ENVIRONMENT_METADATA_MISSING")
		}
	}
	environmentPresent := environment != nil || legacyExists
	environmentMajor := ""
	environmentDisplay := ""
	if environment != nil {
		environmentMajor, _ = kernelMajor(environment.KernelVersion)
		environmentDisplay = environment.KernelVersion
	} else if legacy != nil {
		environmentMajor = legacy.Major
		environmentDisplay = legacy.Version
	}

	if path := os.Getenv("ORBI_EXECUTABLE_PATH"); path != "" {
		if environmentPresent && requested != "" {
			requestedMajor := requested
			if !kernelMajorPattern.MatchString(requested) {
				requestedMajor, _ = kernelMajor(requested)
			}
			if requestedMajor != environmentMajor {
				return runtimeSelection{}, kernelMismatch(environmentDisplay,
					requested, o.Profile)
			}
		}
		if requested != "" || o.ReleaseChannel != "" {
			return runtimeSelection{}, errors.New("KERNEL_SELECTION_CONFLICT")
		}
		if !isRegularFile(path) {
			return runtimeSelection{}, errors.New("INVALID_EXECUTABLE_PATH")
		}
		if err := runtimeFonts(ctx, targetPlatform); err != nil {
			return runtimeSelection{}, err
		}
		return runtimeSelection{executable: path, platform: targetPlatform}, nil
	}

	if environmentPresent {
		if requested != "" {
			requestedMajor := requested
			if !kernelMajorPattern.MatchString(requested) {
				requestedMajor, _ = kernelMajor(requested)
			}
			if requestedMajor != environmentMajor {
				return runtimeSelection{}, kernelMismatch(environmentDisplay,
					requestedKernelVersion(requested, channel), o.Profile)
			}
		}
		if requested == "" {
			requested = environmentMajor
		}
	}
	item, err := selectRelease(requested, channel)
	if err != nil {
		return runtimeSelection{}, err
	}
	if environment != nil && compareKernelVersions(item.Version, environment.KernelVersion) < 0 {
		return runtimeSelection{}, errors.New("ENV_KERNEL_MISMATCH: environment kernel " + environment.KernelVersion +
			", requested kernel " + item.Version + ". Persistent profiles cannot be downgraded.")
	}
	var exe string
	if ctx == nil {
		exe, err = installKernelItem(item)
	} else {
		kernels, e := kernelCacheRoot()
		if e != nil {
			return runtimeSelection{}, e
		}
		err = resource(ctx, "runtime.kernel", object{"root": filepath.Dir(kernels), "item": item}, &exe)
	}
	if err != nil {
		return runtimeSelection{}, err
	}
	if !temporary {
		next := Environment{Version: 1, TargetPlatform: targetPlatform, KernelVersion: item.Version}
		if environment == nil || environment.TargetPlatform != next.TargetPlatform || environment.KernelVersion != next.KernelVersion {
			if _, err := writeEnvironment(directory, next); err != nil {
				return runtimeSelection{}, err
			}
		}
	}
	if err := runtimeFonts(ctx, targetPlatform); err != nil {
		return runtimeSelection{}, err
	}
	return runtimeSelection{executable: exe, platform: targetPlatform}, nil
}

func runtimeFonts(ctx context.Context, platform string) error {
	if ctx != nil {
		root, err := validFontRoot()
		if err != nil {
			return err
		}
		base, _, err := fontBaseURL()
		if err != nil {
			return err
		}
		return resource(ctx, "runtime.fonts", object{"root": root, "base": base, "platform": platform, "prefetch": os.Getenv("ORBI_PREFETCH_FONTS") != "0"}, nil)
	}
	if _, err := syncFonts(platform); err != nil {
		return err
	}
	return nil
}

func isRegularFile(path string) bool {
	if !filepath.IsAbs(path) {
		return false
	}
	info, err := os.Stat(path)
	return err == nil && info.Mode().IsRegular()
}
