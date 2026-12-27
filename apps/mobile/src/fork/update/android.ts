import Constants from "expo-constants";
import { Platform } from "react-native";
export const isForkAndroid =
  Platform.OS === "android" && Boolean(Constants.expoConfig?.extra?.fork);
