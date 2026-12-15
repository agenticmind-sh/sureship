package booking

type SlotFinder struct{}

func (s *SlotFinder) FindOpenSlots(clinicID string) []string { return nil }

func mergeAdjacentSlots(slots []string) []string { return slots }
