package cards

// CodexMultiplier is presentation-only; persisted mode values remain unchanged.
func CodexMultiplier(mode string) string {
	switch mode {
	case "normal":
		return "x1"
	case "fast":
		return "x2.5"
	case "ultrafast":
		return "x8"
	default:
		return ""
	}
}

func CodexModeLabel(mode string) string {
	if x := CodexMultiplier(mode); x != "" {
		return mode + " " + x
	}
	return "normal x1"
}
